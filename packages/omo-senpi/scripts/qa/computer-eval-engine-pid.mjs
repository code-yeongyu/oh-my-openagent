import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { isProcessId } from "./team-e2e-process.mjs"

function recordedPid(runtime) {
  const held = join(runtime, "engine.pid")
  if (existsSync(held)) return readFileSync(held, "utf8")
  return readdirSync(runtime).flatMap((name) => /^fake-sink-(\d+)\.log$/.exec(name)?.[1] ?? [])[0]
}

/** The engine that ran on this runtime directory: held-engine.mjs writes its pid, the fake desktop names its log by it. */
export function enginePid(runtime) {
  const pid = Number(recordedPid(runtime))
  return isProcessId(pid) ? pid : undefined
}
