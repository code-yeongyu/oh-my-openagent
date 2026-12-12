import {
  ABI,
  type ActionReport,
  CALL_ID_METHODS,
  classifyCallChain,
  METHODS,
} from "@oh-my-opencode/omo-computer-protocol"

import { ComputerRefusal } from "./errors.ts"
import { EngineRpc } from "./rpc.ts"
import type { LineTransport } from "./transport.ts"

/** Ceilings enforced at the `tool.computer` boundary; they replace the per-run limits of the removed run cell. */
export interface CallLimits {
  readonly argBytes: number
  readonly replyBytes: number
  readonly calls: number
}

const DEFAULT_LIMITS: CallLimits = { argBytes: 256 * 1024, replyBytes: 8 * 1024 * 1024, calls: 2_000 }

/** One helper's outcome: its value, and for an exec helper the action report and its audit ids. */
export interface HelperResult {
  readonly method: string
  readonly value: unknown
  readonly report: ActionReport | null
  readonly auditIds: readonly string[]
}

export interface CallOptions {
  /** The tool call this helper belongs to; the engine tags the audit record with it. */
  readonly callId: string
}

const EXEC = new Set<string>(METHODS.filter((row) => row.effect === "exec").map((row) => row.name))
const TAGGED = new Set<string>(CALL_ID_METHODS)
const STOP_CHORD = "ctrl+alt+shift+escape"

function abiMajor(abi: unknown): string | undefined {
  return typeof abi === "string" ? abi.split("/")[1]?.split(".")[0] : undefined
}

/** A desktop session over one engine connection; every model-callable helper goes through `call`. */
export class ComputerSession {
  private used = 0
  private readonly rpc: EngineRpc
  private readonly limits: CallLimits

  private constructor(rpc: EngineRpc, limits: CallLimits) {
    this.rpc = rpc
    this.limits = limits
  }

  static async open(transport: LineTransport, limits: CallLimits): Promise<ComputerSession> {
    const rpc = new EngineRpc(transport)
    const hello = await rpc.request("engine.hello", {})
    const abi =
      "result" in hello && typeof hello.result === "object" && hello.result !== null
        ? Reflect.get(hello.result, "abi")
        : undefined
    if (abiMajor(abi) !== abiMajor(ABI)) {
      rpc.close()
      throw new ComputerRefusal("abi_mismatch", `the engine speaks ${String(abi)}, this SDK speaks ${ABI}`)
    }
    for (const [method, params] of [
      ["session.open", { reportMode: "object", allowHostRelayOnlyStop: true, showCursor: false }],
      ["stopPath.start", { chord: STOP_CHORD }],
    ] as const) {
      const reply = await rpc.request(method, params)
      if ("error" in reply) {
        rpc.close()
        throw reply.error
      }
    }
    return new ComputerSession(rpc, limits)
  }

  async call(method: string, params: Readonly<Record<string, unknown>>, options: CallOptions): Promise<HelperResult> {
    const verdict = classifyCallChain([{ method }])
    if (verdict.kind === "refused")
      throw new ComputerRefusal(verdict.reason, `${method} is not a model-callable helper`, method)
    if (this.used >= this.limits.calls)
      throw new ComputerRefusal("call_budget", `this session used its ${this.limits.calls} helper calls`, method)
    const exec = EXEC.has(method)
    const sent = TAGGED.has(method) ? { ...params, callId: options.callId } : params
    if (Buffer.byteLength(JSON.stringify(sent)) > this.limits.argBytes)
      throw new ComputerRefusal("arg_bytes", `${method} arguments exceed ${this.limits.argBytes} bytes`, method)
    this.used += 1
    if (exec) await this.rpc.request("stopPath.heartbeat", {})
    const reply = await this.rpc.request(method, sent)
    if ("error" in reply) throw reply.error
    if (reply.bytes > this.limits.replyBytes)
      throw new ComputerRefusal("reply_bytes", `${method} reply exceeds ${this.limits.replyBytes} bytes`, method)
    if (!exec) return { method, value: reply.result, report: null, auditIds: [] }
    const report = reply.result === null ? null : (reply.result as ActionReport)
    return { method, value: null, report, auditIds: report?.auditIds ?? [] }
  }

  close(): void {
    this.rpc.close()
  }
}

export interface OpenSessionOptions {
  readonly transport: LineTransport
  readonly limits?: Partial<CallLimits>
}

export function openSession({ transport, limits }: OpenSessionOptions): Promise<ComputerSession> {
  return ComputerSession.open(transport, { ...DEFAULT_LIMITS, ...limits })
}
