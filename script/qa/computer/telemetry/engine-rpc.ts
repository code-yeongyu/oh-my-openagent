import type { Subprocess } from "bun"

export class EngineRefusal extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function stringEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value
  return out
}

export class Engine {
  readonly #proc: Subprocess<"pipe", "pipe", "pipe">
  readonly #pending = new Map<number, (line: string) => void>()
  readonly #cleanup: () => void
  #stderr = ""
  #next = 1
  #buffer = ""

  constructor(binary: string, env: Record<string, string>) {
    this.#proc = Bun.spawn([binary, "--stdio"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    void this.#pump()
    void this.#drainStderr()
    this.#cleanup = () => this.#proc.kill()
  }

  async #drainStderr(): Promise<void> {
    const decoder = new TextDecoder()
    for await (const chunk of this.#proc.stderr) {
      this.#stderr = (this.#stderr + decoder.decode(chunk, { stream: true })).slice(-2000)
    }
  }

  async #pump(): Promise<void> {
    const decoder = new TextDecoder()
    for await (const chunk of this.#proc.stdout) {
      this.#buffer += decoder.decode(chunk, { stream: true })
      for (let at = this.#buffer.indexOf("\n"); at >= 0; at = this.#buffer.indexOf("\n")) {
        const line = this.#buffer.slice(0, at)
        this.#buffer = this.#buffer.slice(at + 1)
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        if (!isRecord(parsed) || typeof parsed.id !== "number") continue
        const waiter = this.#pending.get(parsed.id)
        if (waiter !== undefined) {
          this.#pending.delete(parsed.id)
          waiter(line)
        }
      }
    }
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.#next++
    const reply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`${method} did not answer; stderr: ${this.#stderr}`))
      }, 30_000)
      this.#pending.set(id, (line) => {
        clearTimeout(timer)
        resolve(line)
      })
      try {
        this.#proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
        this.#proc.stdin.flush()
      } catch (error) {
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(error)
      }
    })
    const parsed: unknown = JSON.parse(reply)
    if (!isRecord(parsed) || typeof parsed.id !== "number") throw new Error(`${method}: malformed reply`)
    if (parsed.error !== undefined) {
      if (!isRecord(parsed.error)) throw new Error(`${method}: malformed error`)
      const message = typeof parsed.error.message === "string" ? parsed.error.message : "engine refused"
      const data =
        isRecord(parsed.error.data) && typeof parsed.error.data.code === "string" ? parsed.error.data.code : "Error"
      throw new EngineRefusal(data, `${method}: ${message}`)
    }
    return parsed.result
  }

  async close(): Promise<void> {
    try {
      this.#proc.stdin.end()
      await this.#proc.exited
    } catch {
      // the engine already exited; nothing to end
    } finally {
      this.#cleanup()
    }
  }
}
