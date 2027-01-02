import {
  decodeLine,
  type EngineLine,
  encodeCancel,
  type ControlGrantParams,
  encodeRequest,
  isFields,
  type Limits,
  type MethodName,
  type MethodParams,
  RpcError,
  type SessionOpenParams,
  type StopPathStartParams,
} from "@oh-my-opencode/omo-computer-protocol"

import type { ActionReply } from "./cell-stop.ts"
import { type EngineExit, type EngineProcess, spawnEngine } from "./child-process.ts"
import { DesktopHold, GRANT, needsRelease, RELEASE } from "./desktop-hold.ts"
import { type EngineFacts, capabilityFacts, engineFacts } from "./diagnosis.ts"
import {
  cancelled,
  EngineRefusal,
  EngineTransportError,
  type EngineTransportCode,
  NOT_SENT,
  UNCERTAIN,
} from "./errors.ts"
import { cancelledWithReply, outcome } from "./outcomes.ts"
import { acceptHello, isStepResult, isWindowList } from "./replies.ts"
import type { StepResult } from "./session.ts"
import type { EngineStep } from "./steps.ts"
import { armStopPath, isStopped, liftStop, type StopLift, STOP_STATUS } from "./stop-path.ts"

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
  /**
   * How long the engine may take to answer a cancel, or to give the desktop back, before it is killed. A kill leaves
   * the desktop as it is, so this is well above the half second the engine needs, also with a key that sticks.
   */
  readonly cancelGraceMs?: number
  /** How long the engine may take to exit after its stdin ends before it is killed. */
  readonly closeGraceMs?: number
  /** Gives up the start: the process is killed and nothing was sent to the desktop. */
  readonly signal?: AbortSignal
  /** The user may not have their desktop back. The text is for them; no call is left that could answer it. */
  readonly onDesktopLeft?: (message: string) => void
}

export interface ChildEngine {
  readonly backend: "child"
  readonly pid: number | undefined
  /** Resolves when the process is gone, whoever ended it. */
  readonly exited: Promise<void>
  request(step: EngineStep, signal?: AbortSignal): Promise<StepResult | ActionReply>
  /** The app whose window has the user's keyboard now, or `undefined` when no window has it. */
  appInFront(signal?: AbortSignal): Promise<string | undefined>
  /**
   * The user approved the use of the foreground, after a question shown to them. It counts until the next release or
   * the user's stop. A signal that is aborted before it is sent withholds it.
   *
   * A new engine knows no earlier stop, and under full access it takes the foreground without this approval. So the host
   * keeps what it was told of a stop across engines, and treats one that ended during such input as stopped by the user.
   */
  grantForeground(approval: ControlGrantParams, signal?: AbortSignal): Promise<void>
  /** What this computer lacks. It asks nobody for anything and changes nothing. */
  diagnose(signal?: AbortSignal): Promise<EngineFacts>
  /** Whether the user pressed the stop key. The engine then takes no input, whatever else they do. */
  isStopped(): Promise<boolean>
  /**
   * The user takes back a stop of theirs. Only their own command may cause it, and it approves nothing: `takeBack` ends
   * what the host still holds as allowed, before the engine takes input again.
   */
  liftStop(takeBack: () => Promise<void>, signal?: AbortSignal): Promise<StopLift>
  /**
   * The user wrote to the agent, so what they stopped before may be asked for again. Nothing is sent while a call runs:
   * the user may stop that call after they wrote, and the later word counts.
   */
  userMessage(): Promise<void>
  /**
   * The end of a piece of work: the approval for the foreground is over and the user gets the desktop back. Ends that
   * come together share one release, and nothing is sent when no input can have taken the desktop. It never rejects;
   * `onDesktopLeft` says when it failed.
   */
  releaseDesktop(): Promise<void>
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
  /** Set when the engine has to answer soon: the caller gave up on the call, or it is the release. */
  grace: ReturnType<typeof setTimeout> | undefined
}

/** JSON-RPC's own code for a method the engine does not serve, as a refusal names it. */
const NOT_SERVED = "JSONRPC_-32601"

/** The handshake is small. Until the engine states its limits, nothing longer is read or sent. */
const HANDSHAKE_LIMITS = { maxRequestBytes: 65_536, maxResponseBytes: 65_536 }

/** Starts an engine that speaks this protocol and hands it to `prepare`. When either fails, the process is gone. */
async function start<T>(
  { signal, ...options }: LaunchOptions,
  prepare: (connection: Connection) => Promise<T>,
): Promise<{ readonly connection: Connection; readonly prepared: T }> {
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
    return { connection, prepared: await prepare(connection) }
  } catch (error) {
    await connection.kill()
    throw signal?.aborted ? cancelledBeforeSend(signal) : error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", giveUp)
  }
}

/**
 * Asks an engine that opens no session what this computer lacks. It listens for no key either: the listener could make
 * the system ask the user for a permission.
 */
export async function diagnoseEngine(options: Omit<LaunchOptions, "session" | "stopPath">): Promise<EngineFacts> {
  const { connection, prepared } = await start(options, (connection) => readFacts(connection, false))
  await connection.close()
  return prepared
}

/**
 * The user takes back a stop that an earlier engine left on this computer. Under it no engine opens a session, so this
 * one opens none, and has no token to show.
 */
export async function liftStopBeforeSession(options: Omit<LaunchOptions, "session" | "stopPath">): Promise<StopLift> {
  const { connection, prepared } = await start(options, (connection) => liftStop(connection, "", async () => {}))
  await connection.close()
  return prepared
}

/** Starts an engine and opens its one session. */
export async function launchEngine(options: LaunchOptions): Promise<ChildEngine> {
  const { connection, prepared: resumeToken } = await start(options, async (connection) => {
    const opened = await connection.call("session.open", { ...options.session, reportMode: "object" })
    if (options.stopPath !== undefined) await armStopPath(connection, options.stopPath)
    return isFields(opened) && typeof opened.resumeToken === "string" ? opened.resumeToken : ""
  })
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
    async appInFront(signal) {
      const windows = await connection.call("windows", {}, signal)
      if (isWindowList(windows)) return windows.find(({ focused }) => focused)?.app
      connection.fail("COMPUTER_PROTOCOL_ERROR", "The engine answered windows with another shape")
      throw new EngineTransportError("COMPUTER_PROTOCOL_ERROR", "The engine answered windows badly", NOT_SENT)
    },
    async grantForeground(approval, signal) {
      await connection.call(GRANT, approval, signal)
    },
    diagnose: (signal) => readFacts(connection, options.stopPath !== undefined, signal),
    isStopped: () => isStopped(connection),
    liftStop: (takeBack, signal) => liftStop(connection, resumeToken, takeBack, signal),
    async userMessage() {
      if (connection.isIdle) await connection.call("control.userMessage", {})
    },
    releaseDesktop: () => connection.releaseDesktop(),
    close: () => connection.close(),
  }
}

async function readFacts(connection: Connection, isArmed: boolean, signal?: AbortSignal): Promise<EngineFacts> {
  const facts = await connection.call("diagnose", {}, signal).then(
    (reply) => engineFacts(reply, isArmed),
    async (error: unknown) => {
      // Some desktops have nothing to measure. Their engine still knows its own listener.
      if (!(error instanceof EngineRefusal && error.code === NOT_SERVED)) throw error
      return capabilityFacts(await connection.call("capabilities", {}, signal), isArmed)
    },
  )
  if (facts !== null) return { ...facts, isStopped: await isStopped(connection, signal) }
  connection.fail("COMPUTER_PROTOCOL_ERROR", "The engine answered diagnose with another shape")
  throw new EngineTransportError("COMPUTER_PROTOCOL_ERROR", "The engine answered diagnose badly", NOT_SENT)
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
  readonly #desktop: DesktopHold
  readonly #queue: Call[] = []
  #active: Call | undefined
  /** IDs are never reused, so a reply can only ever match the call that caused it. */
  #nextId = 1
  /** Why no further call is taken. The first reason wins. */
  #ended: { readonly code: EngineTransportCode; readonly message: string } | undefined
  #releasing: Promise<void> | undefined

  constructor(options: LaunchOptions) {
    this.#desktop = new DesktopHold(options.onDesktopLeft ?? (() => {}))
    this.#cancelGraceMs = options.cancelGraceMs ?? 2_500
    this.#closeGraceMs = options.closeGraceMs ?? 3_000
    this.#process = spawnEngine(
      { ...options, args: options.args ?? ["--stdio"] },
      {
        maxLineBytes: () => this.limits.maxResponseBytes,
        onLine: (line) => this.#receive(line),
        onOversizedLine: () => this.fail("COMPUTER_RESPONSE_TOO_LARGE", "The engine exceeded its response limit"),
        onExit: (exit) => this.#exited(exit),
      },
    )
  }

  get pid(): number | undefined {
    return this.#process.pid
  }

  get exited(): Promise<void> {
    return this.#process.exited
  }

  /** No call is under way that the user could stop. Asking whether they did is none. */
  get isIdle(): boolean {
    return [this.#active, ...this.#queue].every((call) => call === undefined || call.method === STOP_STATUS)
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

  /**
   * The release waits in the queue behind the call that runs. Whoever needs it soon cancels that call first; then both
   * have the bound of a cancel.
   */
  releaseDesktop(): Promise<void> {
    // One that is still to be answered covers this one too, unless an input or an approval will follow it.
    const last = this.#queue.findLastIndex(({ method }) => method === RELEASE)
    if (this.#releasing && !this.#queue.slice(last + 1).some(({ method }) => needsRelease(method)))
      return this.#releasing
    const releasing = this.#release().finally(() => {
      if (this.#releasing === releasing) this.#releasing = undefined
    })
    this.#releasing = releasing
    return releasing
  }

  async #release(): Promise<void> {
    // An input without an answer may be taking the foreground right now, and an approval may be about to count.
    const isUnderWay = [this.#active, ...this.#queue].some((call) => call !== undefined && needsRelease(call.method))
    if ((!this.#desktop.isOwedRelease && !isUnderWay) || this.#ended) return
    // A release that failed, or an engine that went away with it, was told to the user when it was seen.
    await this.call(RELEASE, {}).catch(() => undefined)
  }

  /** Whoever closes has no use for more input, so a call that still runs is cancelled. */
  async close(): Promise<void> {
    this.#ended ??= { code: "COMPUTER_ENGINE_CLOSED", message: "The engine was closed" }
    this.#rejectQueue(this.#ended)
    if (this.#active) this.#process.write(encodeCancel(this.#active.id))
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
      throw new EngineTransportError("COMPUTER_REQUEST_TOO_LARGE", cause.message, NOT_SENT, {
        cause,
      })
    }
  }

  #sendNext(): void {
    if (this.#active || this.#ended) return
    const call = (this.#active = this.#queue.shift())
    if (!call) return
    if (call.method === RELEASE) this.#limit(call, "The engine was killed because it did not give the desktop back")
    this.#process.write(call.line)
  }

  #limit(call: Call, message: string): void {
    call.grace = setTimeout(() => this.fail("COMPUTER_ENGINE_CLOSED", message), this.#cancelGraceMs)
  }

  #cancel(call: Call): void {
    if (call !== this.#active) {
      this.#queue.splice(this.#queue.indexOf(call), 1)
      call.settle({ error: cancelledBeforeSend(call.signal) })
      return
    }
    // The call may already be typing. Its reply says how far it got, so wait for it, but not for long.
    this.#limit(call, "The engine was killed after it ignored a cancel")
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
    // Before the word to the user: who hears it may cancel this call, which is over and no longer in the queue.
    call.settle(call.signal?.aborted ? { error: cancelledWithReply(call.method, line, call.signal) } : outcome(line))
    this.#desktop.replied(call.method, line)
    this.#sendNext()
  }

  #exited(exit: EngineExit): void {
    const ended = (this.#ended ??= { code: "COMPUTER_ENGINE_EXITED", message: exit.reason })
    const call = this.#active
    this.#active = undefined
    if (call) {
      const closed = new EngineTransportError(ended.code, ended.message, UNCERTAIN)
      call.settle({ error: call.signal?.aborted ? cancelled(call.signal, UNCERTAIN) : closed })
    }
    this.#rejectQueue(ended)
    this.#desktop.exited(exit, call?.method)
  }

  #rejectQueue({ code, message }: { readonly code: EngineTransportCode; readonly message: string }): void {
    for (const call of this.#queue.splice(0)) call.settle({ error: new EngineTransportError(code, message, NOT_SENT) })
  }
}

const cancelledBeforeSend = (signal: AbortSignal | undefined) => cancelled(signal, NOT_SENT)
