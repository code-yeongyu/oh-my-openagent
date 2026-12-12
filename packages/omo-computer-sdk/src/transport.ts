import { spawn } from "node:child_process"

/** One NDJSON connection to an engine: whole lines out, whole lines in. */
export interface LineTransport {
  send(line: string): void
  onLine(listener: (line: string) => void): void
  close(): void
}

/** Starts the engine binary on its stdio transport (`--stdio`). */
export function spawnEngine(path: string, env: Readonly<Record<string, string>> = {}): LineTransport {
  const child = spawn(path, ["--stdio"], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] })
  let listener: ((line: string) => void) | undefined
  let buffer = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      if (line.trim() !== "") listener?.(line)
    }
  })
  return {
    send: (line) => {
      child.stdin.write(`${line}\n`)
    },
    onLine: (next) => {
      listener = next
    },
    close: () => {
      child.stdin.end()
      child.kill()
    },
  }
}
