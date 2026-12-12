import type { LineTransport } from "../src/index.ts"

type Request = { readonly id: number; readonly method: string; readonly params: Record<string, unknown> }
type Answer = { readonly result?: unknown; readonly error?: unknown; readonly notify?: readonly unknown[] }

/** An engine stand-in: answers each request through `answer`, records every request it saw. */
export class ScriptedTransport implements LineTransport {
  readonly requests: Request[] = []
  private listener: ((line: string) => void) | undefined
  closed = false

  private readonly answer: (request: Request) => Answer

  constructor(answer: (request: Request) => Answer) {
    this.answer = answer
  }

  onLine(listener: (line: string) => void): void {
    this.listener = listener
  }

  send(line: string): void {
    const request: Request = JSON.parse(line)
    this.requests.push(request)
    const { result, error, notify = [] } = this.answer(request)
    const reply =
      error === undefined
        ? { jsonrpc: "2.0", id: request.id, result: result ?? null }
        : { jsonrpc: "2.0", id: request.id, error }
    queueMicrotask(() => {
      this.listener?.(JSON.stringify(reply))
      for (const message of notify) this.listener?.(JSON.stringify(message))
    })
  }

  close(): void {
    this.closed = true
  }
}

const HELLO = {
  protocolVersion: "1",
  engineVersion: "0.0.0",
  buildSha: "test",
  abi: "omo-computer/1",
  features: ["action-report"],
  generation: 1,
  limits: { maxRequestBytes: 1 << 20, maxResponseBytes: 1 << 20, maxFrameBytes: 1 << 20 },
  machineId: "m",
}

/** The handshake every session performs, then `rest` for the helper calls. */
export function engine(rest: (request: Request) => Answer): (request: Request) => Answer {
  return (request) => {
    if (request.method === "engine.hello") return { result: HELLO }
    if (request.method === "session.open") return { result: { capabilities: {}, resumeToken: "t" } }
    if (request.method.startsWith("stopPath.")) return { result: { suspended: false } }
    return rest(request)
  }
}
