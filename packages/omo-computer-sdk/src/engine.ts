import {
  decodeLine,
  type EngineLine,
  encodeCancel,
  encodeRequest,
  type Limits,
  type MethodName,
  type MethodParams,
  RpcError,
  type SessionOpenParams,
  type StopPathStartParams,
} from "@oh-my-opencode/omo-computer-protocol"

import { type EngineProcess, spawnEngine } from "./child-process.ts"
import { cancelled, EngineTransportError, type EngineTransportCode, NOT_SENT, UNCERTAIN } from "./errors.ts"
import { acceptHello, isStepResult, refusal } from "./replies.ts"
import type { ActionReply, StepResult } from "./session.ts"
import type { EngineStep } from "./steps.ts"

/** What the host decides about its engine. None of it can come from a step. */
export interface LaunchOptions {
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  /** Reports are always objects: the SDK reads each audit ID and effect from them. */
  readonly session?: Omit<SessionOpenParams, "reportMode">
  /** Arms the user's stop path. Without it the engine refuses input and still serves reads. */
  readonly stopPath?: StopPathStartParams
  readonly startTimeoutMs?: number
  /** How long a cancelled call may take to answer before the engine is killed. */
  readonly cancelGraceMs?: number
  /** How long the engine may take to exit after its stdin ends before it is killed. */
  readonly closeGraceMs?: number
  /** Gives up the start: the process is killed and nothing was sent to the desktop. */
  readonly signal?: AbortSignal
}

export interface ChildEngine {
  readonly backend: "child"
  readonly pid: number | undefined
  /** Resolves when the process is gone, whoever ended it. */
  readonly exited: Promise<void>
  request(step: EngineStep, signal?: AbortSignal): Promise<StepResult | ActionReply>
  /** Resolves once the process is gone. A call already sent still gets its reply when it comes in time. */
  close(): Promise<void>
}

interface Call {
  readonly id: number
  readonly method: MethodName
  readonly line: string
  readonly signal: AbortSignal | undefined
  readonly onAbort: () => void
  readonly settle: (outcome: { readonly value: unknown } | { readonly error: Error }) => void
  /** Set when the caller gave up on a call the engine already has. */
  grace: ReturnType<typeof setTimeout> | undefined
}

/** The handshake is small. Until the engine states its limits, nothing longer is read or sent. */
const HANDSHAKE_LIMITS = { maxRequestBytes: 65_536, maxResponseBytes: 65_536 }

/** Starts an engine, checks that it speaks this protocol and opens its one session. */
export async function launchEngine({ signal, ...options }: LaunchOptions): Promise<ChildEngine> {
  if (signal?.aborted) throw cancelledBeforeSend(signal)
  const connection = new Connection(options)
  const giveUp = () => connection.fail("COMPUTER_CANCELLED", "The engine start was cancelled")
  signal?.addEventListener("abort", giveUp, { once: true })
  const timer = setTimeout(
    () => connection.fail("COMPUTER_ENGINE_START_TIMEOUT", "The engine did not start in time"),
    options.startTimeoutMs ?? 10_000,
  )
  try {
    const limits = acceptHello(await connection.call("engine.hello", {}))
    if (limits === null) {
      throw new EngineTransportError(
        "COMPUTER_ENGINE_INCOMPATIBLE",
        "The engine speaks another protocol version",
        NOT_SENT,
      )
    }
    connection.limits = limits
    await connection.call("session.open", { ...options.session, reportMode: "object" })
    if (options.stopPath !== undefined) await connection.call("stopPath.start", options.stopPath)
  } catch (error) {
    await connection.kill()
    throw signal?.aborted ? cancelledBeforeSend(signal) : error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", giveUp)
  }
  return {
    backend: "child",
    pid: connection.pid,
    exited: connection.exited,
    async request({ method, params }, signal) {
      const result = await connection.call(method, params, signal)
      if (isStepResult(method, result)) return result
      connection.fail("COMPUTER_PROTOCOL_ERROR", `The engine answered ${method} with another shape`)
      throw new EngineTransportError("COMPUTER_PROTOCOL_ERROR", `The engine answered ${method} badly`, UNCERTAIN)
    },
    close: () => connection.close(),
  }
}

/**
 * One request at a time over one engine process. The engine is serial, so holding later calls here
 * keeps their order and lets a call that is cancelled in the queue be reported as never sent.
 */
class Connection {
  limits: Pick<Limits, "maxRequestBytes" | "maxResponseBytes"> = HANDSHAKE_LIMITS
  readonly #process: EngineProcess
  readonly #cancelGraceMs: number
  readonly #closeGraceMs: number
  readonly #queue: Call[] = []
  #active: Call | undefined
  /** IDs are never reused, so a reply can only ever match the call that caused it. */
  #nextId = 1
  /** Why no further call is taken. The first reason wins. */
  #ended: { readonly code: EngineTransportCode; readonly message: string } | undefined

  constructor(options: LaunchOptions) {
    this.#cancelGraceMs = options.cancelGraceMs ?? 750
    this.#closeGraceMs = options.closeGraceMs ?? 3_000
    this.#process = spawnEngine(
      { ...options, args: options.args ?? ["--stdio"] },
      {
        maxLineBytes: () => this.limits.maxResponseBytes,
        onLine: (line) => this.#receive(line),
        onOversizedLine: () => this.fail("COMPUTER_RESPONSE_TOO_LARGE", "The engine exceeded its response limit"),
        onExit: (reason) => this.#exited(reason),
      },
    )
  }

  get pid(): number | undefined {
    return this.#process.pid
  }

  get exited(): Promise<void> {
    return this.#process.exited
  }

  call<M extends MethodName>(method: M, params: Readonly<MethodParams[M]>, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.#ended) throw new EngineTransportError(this.#ended.code, this.#ended.message, NOT_SENT)
      if (signal?.aborted) throw cancelledBeforeSend(signal)
      const id = this.#nextId++
      const call: Call = {
        id,
        method,
        line: this.#encode(id, method, params),
        signal,
        grace: undefined,
        onAbort: () => this.#cancel(call),
        settle: (outcome) => {
          clearTimeout(call.grace)
          signal?.removeEventListener("abort", call.onAbort)
          if ("error" in outcome) reject(outcome.error)
          else resolve(outcome.value)
        },
      }
      signal?.addEventListener("abort", call.onAbort, { once: true })
      this.#queue.push(call)
      this.#sendNext()
    })
  }

  /** Ends the connection for a fault of the engine. Its calls settle when the process is gone. */
  fail(code: EngineTransportCode, message: string): void {
    this.#ended ??= { code, message }
    this.#process.kill()
  }

  kill(): Promise<void> {
    this.fail("COMPUTER_ENGINE_CLOSED", "The engine was closed")
    return this.#process.exited
  }

  async close(): Promise<void> {
    this.#ended ??= { code: "COMPUTER_ENGINE_CLOSED", message: "The engine was closed" }
    this.#rejectQueue(this.#ended)
    this.#process.end()
    const timer = setTimeout(() => this.#process.kill(), this.#closeGraceMs)
    await this.#process.exited
    clearTimeout(timer)
  }

  #encode<M extends MethodName>(id: number, method: M, params: Readonly<MethodParams[M]>): string {
    try {
      return encodeRequest(id, method, params, this.limits)
    } catch (cause) {
      if (!(cause instanceof RpcError)) throw cause
      throw new EngineTransportError("COMPUTER_REQUEST_TOO_LARGE", cause.message, NOT_SENT, { cause })
    }
  }

  #sendNext(): void {
    if (this.#active || this.#ended) return
    this.#active = this.#queue.shift()
    if (this.#active) this.#process.write(this.#active.line)
  }

  #cancel(call: Call): void {
    if (call !== this.#active) {
      this.#queue.splice(this.#queue.indexOf(call), 1)
      call.settle({ error: cancelledBeforeSend(call.signal) })
      return
    }
    // The call may already be typing. Its reply says how far it got, so wait for it, but not for long.
    call.grace = setTimeout(
      () => this.fail("COMPUTER_ENGINE_CLOSED", "The engine was killed after it ignored a cancel"),
      this.#cancelGraceMs,
    )
    this.#process.write(encodeCancel(call.id))
  }

  #receive(bytes: Uint8Array): void {
    let line: EngineLine
    try {
      line = decodeLine(bytes)
    } catch (error) {
      if (!(error instanceof RpcError)) throw error
      this.fail("COMPUTER_PROTOCOL_ERROR", error.message)
      return
    }
    if (line.kind === "notification") return
    const call = this.#active
    if (!call || line.id !== call.id) {
      this.fail("COMPUTER_PROTOCOL_ERROR", `The engine answered request ${line.id}, which is not running`)
      return
    }
    this.#active = undefined
    call.settle(call.signal?.aborted ? { error: cancelledWithReply(call, line) } : outcome(line))
    this.#sendNext()
  }

  #exited(reason: string): void {
    const ended = (this.#ended ??= { code: "COMPUTER_ENGINE_EXITED", message: reason })
    const call = this.#active
    this.#active = undefined
    if (call) {
      const closed = new EngineTransportError(ended.code, ended.message, UNCERTAIN)
      call.settle({ error: call.signal?.aborted ? cancelled(call.signal, UNCERTAIN) : closed })
    }
    this.#rejectQueue(ended)
  }

  #rejectQueue({ code, message }: { readonly code: EngineTransportCode; readonly message: string }): void {
    for (const call of this.#queue.splice(0)) call.settle({ error: new EngineTransportError(code, message, NOT_SENT) })
  }
}

type Reply = Exclude<EngineLine, { kind: "notification" }>

function outcome(line: Reply) {
  return line.kind === "result" ? { value: line.result } : { error: refusal(line) }
}

const cancelledBeforeSend = (signal: AbortSignal | undefined) => cancelled(signal, NOT_SENT)

/** A late reply never completes a cancelled call. It only says what the call did before it stopped. */
function cancelledWithReply(call: Call, line: Reply): EngineTransportError {
  if (line.kind === "refusal") {
    const { disposition, report } = refusal(line)
    return cancelled(call.signal, report?.disposition ?? disposition ?? UNCERTAIN, report)
  }
  switch (call.method) {
    case "click":
    case "typeText": {
      const report = isStepResult(call.method, line.result) ? line.result : null
      return report && "disposition" in report
        ? cancelled(call.signal, report.disposition, report)
        : cancelled(call.signal, UNCERTAIN)
    }
    case "apps.get": {
      if (!isStepResult(call.method, line.result) || !line.result || !("launch" in line.result)) {
        return cancelled(call.signal, isStepResult(call.method, line.result) ? NOT_SENT : UNCERTAIN)
      }
      const { launch } = line.result
      return cancelled(call.signal, launch?.disposition ?? NOT_SENT, launch)
    }
    default:
      return cancelled(call.signal, NOT_SENT)
  }
}
