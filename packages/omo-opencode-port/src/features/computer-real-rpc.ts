// Real-engine RPC mode for the actual Rust binary (senpi-desktop protocol):
// NDJSON JSON-RPC 2.0 over `--stdio`, handshake `session.open` (params all
// defaulted upstream), then typed methods: capabilities / capture / observe /
// click ... with camelCase params (crates/omo-computer-core params, verified
// live against target/debug/omo-computer-engine with OMO_COMPUTER_BACKEND=fake).
// The generic port-shaped RpcComputerEngine (computer-use.ts) stays default;
// this mode is opt-in via deps.protocol="real" / OMO_PORT_COMPUTER_PROTOCOL=real.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import {
  LocalEngineLocator,
  UNAVAILABLE_ENGINE_REASON,
  type ComputerAction,
  type ComputerEnginePort,
  type ComputerProbe,
  type ComputerRunResult,
} from "./computer-use.ts"

export interface RealRpcOptions {
  locator?: ComputerEnginePort
  backend?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  spawnFn?: (bin: string, env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams
}

function verbOf(action: ComputerAction): string {
  if (typeof action === "string") return action
  return String(action.method ?? action.action ?? action.type ?? action.name ?? action.operation ?? action.verb ?? "")
}

function restOf(action: ComputerAction): Record<string, unknown> {
  if (typeof action === "string") return {}
  const { method: _m, action: _a, type: _t, name: _n, operation: _o, verb: _v, ...rest } = action
  return rest
}

export class RealRpcComputerEngine implements ComputerEnginePort {
  private readonly locator: ComputerEnginePort
  private child: ChildProcessWithoutNullStreams | null = null
  private buf = ""
  private readonly waiters: Array<(line: string) => void> = []
  private nextId = 1
  private capabilities: unknown

  constructor(private readonly opts: RealRpcOptions = {}) {
    this.locator = opts.locator ?? new LocalEngineLocator()
  }

  async probe(): Promise<ComputerProbe> {
    return this.locator.probe()
  }

  private spawnChild(bin: string): ChildProcessWithoutNullStreams {
    const env: NodeJS.ProcessEnv = { ...(this.opts.env ?? process.env) }
    const backend = this.opts.backend ?? env.OMO_COMPUTER_BACKEND
    if (backend) env.OMO_COMPUTER_BACKEND = backend
    const child = this.opts.spawnFn
      ? this.opts.spawnFn(bin, env)
      : spawn(bin, ["--stdio"], { stdio: ["pipe", "pipe", "pipe"], env })
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      this.buf += chunk
      const lines = this.buf.split("\n")
      this.buf = lines.pop() ?? ""
      for (const line of lines) {
        if (!line.trim()) continue
        const w = this.waiters.shift()
        if (w) w(line.trim())
      }
    })
    return child
  }

  private call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.child
    if (!child) return Promise.reject(new Error("engine child not spawned"))
    const timeoutMs = this.opts.timeoutMs ?? 5000
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("engine rpc timeout")), timeoutMs)
      this.waiters.push((line) => {
        clearTimeout(timer)
        try {
          resolve(JSON.parse(line) as Record<string, unknown>)
        } catch {
          reject(new Error("engine rpc malformed response"))
        }
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params })}\n`)
    })
  }

  private async ensureSession(bin: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.child && this.capabilities !== undefined) return { ok: true }
    this.teardown()
    this.child = this.spawnChild(bin)
    try {
      const open = await this.call("session.open", {})
      const result = open["result"] as Record<string, unknown> | undefined
      const caps = result?.["capabilities"] as Record<string, unknown> | undefined
      if (!caps || typeof caps["backend"] !== "string") {
        return { ok: false, error: `engine session.open failed: ${rpcErrorText(open)}` }
      }
      this.capabilities = caps
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async run(action: ComputerAction): Promise<ComputerRunResult> {
    const probe = await this.probe()
    if (!probe.available || !probe.path) return { ok: false, error: UNAVAILABLE_ENGINE_REASON }
    const session = await this.ensureSession(probe.path)
    if (!session.ok) return { ok: false, error: session.error }
    const verb = verbOf(action).toLowerCase()
    const rest = restOf(action)
    let method: string
    let params: Record<string, unknown>
    switch (verb) {
      case "capabilities":
      case "probe":
        method = "capabilities"; params = {}; break
      case "screenshot":
      case "capture":
        method = "capture"
        params = { target: String(rest["target"] ?? "screen"), caps: null, excludeWindowTitles: [], crosshair: { x: 0, y: 0 }, cursor: false, ...rest }
        break
      case "observe":
        method = "observe"; params = { target: String(rest["target"] ?? "screen"), ...rest }; break
      case "click":
        method = "click"; params = { ...rest }; break
      default:
        return { ok: false, error: `unsupported real-engine action: ${verb || "(empty)"}` }
    }
    try {
      const reply = await this.call(method, params)
      if (reply["error"]) return { ok: false, error: rpcErrorText(reply) }
      return { ok: true, output: reply["result"] }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async stop(): Promise<void> {
    if (this.child) {
      try { await this.call("session.close", {}) } catch { /* best-effort close */ }
    }
    this.teardown()
  }

  async resume(): Promise<void> {
    this.capabilities = undefined
    this.teardown()
  }

  private teardown(): void {
    if (this.child) {
      try { this.child.stdin.end() } catch { /* already closed */ }
      try { this.child.kill() } catch { /* already dead */ }
      this.child = null
    }
    this.waiters.length = 0
    this.capabilities = undefined
  }
}

function rpcErrorText(reply: Record<string, unknown>): string {
  const err = reply["error"] as Record<string, unknown> | undefined
  if (err && typeof err["message"] === "string") return err["message"]
  return "engine rpc error"
}
