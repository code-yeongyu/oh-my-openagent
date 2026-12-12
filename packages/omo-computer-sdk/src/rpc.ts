import { ComputerStepError } from "./errors.ts"
import type { LineTransport } from "./transport.ts"

type Settle = { resolve: (value: Reply) => void }
type Reply = { readonly result: unknown; readonly bytes: number } | { readonly error: ComputerStepError }

function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null
}

/** JSON-RPC 2.0 over one line transport: requests matched to replies by id. */
export class EngineRpc {
  private nextId = 1
  private readonly pending = new Map<number, { method: string; settle: Settle }>()

  private readonly transport: LineTransport

  constructor(transport: LineTransport) {
    this.transport = transport
    transport.onLine((line) => this.receive(line))
  }

  request(method: string, params: unknown): Promise<Reply> {
    const id = this.nextId++
    return new Promise((resolve) => {
      this.pending.set(id, { method, settle: { resolve } })
      this.transport.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    })
  }

  close(): void {
    this.transport.close()
    for (const [id, { method, settle }] of this.pending) {
      this.pending.delete(id)
      settle.resolve({ error: new ComputerStepError(method, -32000, "the engine connection closed", null) })
    }
  }

  private receive(line: string): void {
    const message = record(JSON.parse(line))
    const id = message?.["id"]
    if (message === null || typeof id !== "number") return
    const waiter = this.pending.get(id)
    if (waiter === undefined) return
    this.pending.delete(id)
    const error = record(message["error"])
    if (error === null) {
      waiter.settle.resolve({ result: message["result"] ?? null, bytes: Buffer.byteLength(line) })
      return
    }
    const code = typeof error["code"] === "number" ? error["code"] : -32000
    const text = typeof error["message"] === "string" ? error["message"] : "engine error"
    waiter.settle.resolve({ error: new ComputerStepError(waiter.method, code, text, record(error["data"])) })
  }
}
