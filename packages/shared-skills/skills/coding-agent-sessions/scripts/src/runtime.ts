// The real process boundary: environment, the one external command (`opencode`), the clock and the worker count.
// The SDK takes these as an injected `Runtime`, so tests run on a synthetic home with a fixed clock and no binaries.
import { availableParallelism, homedir } from "node:os"
import type { Env, Exec } from "./types.ts"

export type Runtime = {
  readonly env: Env
  readonly exec: Exec
  readonly nowMs: () => number
  readonly defaultWorkers: number
}

const nodeExec: Exec = async (argv, timeoutMs) => {
  const [command, ...args] = argv
  const binary = command === undefined ? null : Bun.which(command)
  if (binary === null) return undefined
  try {
    const child = Bun.spawn([binary, ...args], { stdout: "pipe", stderr: "ignore", timeout: timeoutMs })
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return child.signalCode === null ? { code, stdout } : undefined
  } catch (error) {
    if (error instanceof Error) return undefined
    throw error
  }
}

export function defaultRuntime(): Runtime {
  const cores = availableParallelism()
  return {
    env: { home: homedir(), get: (name) => process.env[name] },
    exec: nodeExec,
    nowMs: () => Date.now(),
    defaultWorkers: Math.min(Math.max(cores * 4, 8), 64),
  }
}
