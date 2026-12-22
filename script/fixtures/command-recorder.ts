import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** Puts a shim for `command` in `binDir` that logs its arguments and runs the real one. Returns the recorded calls. */
export function recordCommand(binDir: string, command: string): () => string[] {
  const real = Bun.which(command)
  if (!real) throw new Error(`${command} is not installed`)
  const log = join(binDir, `${command}.calls`)
  writeFileSync(join(binDir, command), `#!/bin/sh\nprintf '%s\\0' "$*" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 })
  return () => (existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : [])
}
