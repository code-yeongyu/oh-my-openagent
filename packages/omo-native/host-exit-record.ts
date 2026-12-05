// omo#15673: a supervisor or host child that ends leaves one line saying why. The engine's own exit paths report to
// stderr.log (rotated by the next start) and, for the child's end, crashes.jsonl; a process killed before any exit path
// ran (SIGKILL, an OOM kill, a signal nobody handles) left nothing. Every host process the compiled entry starts appends
// a `start` line here and an `exit` line from its exit path; a `start` with no `exit` whose process is gone is recorded
// as `vanished` by the next host process that starts, so no end goes unrecorded.

import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from "node:fs"
import os from "node:os"
import { join } from "node:path"

import { launchOptions } from "./compile-args"
import { isInternalSupervisorLaunch } from "./supervisor-fast-path"

export type HostProcessRole = "supervisor" | "host"

const LOG_MODE = 0o600
/** One rotated generation is kept; a log this size holds tens of thousands of starts. */
const LOG_ROTATE_BYTES = 1024 * 1024
/** The engine handles these two on every platform it runs a host on; nothing else is observed. */
const OBSERVED_SIGNALS = ["SIGTERM", "SIGHUP"] as const

export function hostExitLogPath(agentDir: string): string {
  return join(agentDir, "rpc-host-daemon", "host-exits.jsonl")
}

/** The lifecycle supervisor, or the socket host child it spawns; any other launch is not a host process. */
export function hostProcessRole(args: readonly string[]): HostProcessRole | undefined {
  if (isInternalSupervisorLaunch(args)) return "supervisor"
  const options = launchOptions(args)
  const mode = options.indexOf("--mode")
  const socketHost =
    mode !== -1 && options[mode + 1] === "rpc" && options.includes("--multi-session") && options.includes("--listen")
  return socketHost ? "host" : undefined
}

type Line = Readonly<Record<string, unknown>> & { readonly event: "start" | "exit"; readonly pid: number }

function optionValue(args: readonly string[], name: string): string | undefined {
  const options = launchOptions(args)
  const index = options.indexOf(name)
  return index === -1 ? undefined : options[index + 1]
}

function append(path: string, line: Line): void {
  try {
    appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: LOG_MODE })
  } catch {
    // The record annotates an exit; a full disk or a removed agent dir must never change how the process ends.
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function readLines(path: string): Line[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((text) => text.length > 0)
      .flatMap((text) => {
        try {
          return [JSON.parse(text) as Line]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}

/** Records, as `vanished`, every earlier host process whose `start` has no `exit` and whose pid is gone. */
function recordVanished(path: string, detectedBy: number): void {
  const open = new Map<number, Line>()
  for (const line of readLines(path)) {
    if (line.event === "start") open.set(line.pid, line)
    else open.delete(line.pid)
  }
  for (const [pid, start] of open) {
    if (pid === detectedBy || alive(pid)) continue
    append(path, {
      event: "exit",
      at: new Date().toISOString(),
      pid,
      role: start.role,
      socket: start.socket,
      version: start.version,
      startedAt: start.at,
      reason: "vanished",
      detail: "ended without running its exit path (SIGKILL, an OOM kill, or an unhandled signal)",
      detectedBy,
    })
  }
}

function rotateIfLarge(path: string): void {
  try {
    if (existsSync(path) && statSync(path).size > LOG_ROTATE_BYTES) renameSync(path, `${path}.1`)
  } catch {
    // A concurrent starter rotated it first.
  }
}

/**
 * Arms the record for this host process. Observers only: a signal the engine has not yet claimed still ends the
 * process the default way, and an uncaught error still crashes it.
 */
export function recordHostExits(input: {
  readonly role: HostProcessRole
  readonly args: readonly string[]
  readonly agentDir: string
  readonly version: string
}): void {
  const daemonDir = join(input.agentDir, "rpc-host-daemon")
  if (!existsSync(daemonDir)) return
  const path = hostExitLogPath(input.agentDir)
  rotateIfLarge(path)
  recordVanished(path, process.pid)
  const startedAt = Date.now()
  const identity = {
    pid: process.pid,
    ppid: process.ppid,
    role: input.role,
    socket: optionValue(input.args, input.role === "supervisor" ? "--socket" : "--listen"),
    version: input.version,
  }
  append(path, { event: "start", at: new Date(startedAt).toISOString(), ...identity })
  let signal: string | undefined
  let crash: string | undefined
  let recorded = false
  const recordExit = (code: number): void => {
    if (recorded) return
    recorded = true
    append(path, {
      event: "exit",
      at: new Date().toISOString(),
      ...identity,
      reason: crash !== undefined ? `crash: ${crash}` : signal !== undefined ? `signal:${signal}` : `exit:${code}`,
      code,
      uptimeMs: Date.now() - startedAt,
      rssBytes: process.memoryUsage.rss(),
      maxRssBytes: process.resourceUsage().maxRSS * 1024,
    })
  }
  for (const name of OBSERVED_SIGNALS) {
    const observe = (): void => {
      signal = name
      if (process.listenerCount(name) > 1) return
      // Nobody else handles it yet: record it, then end the way the signal would have without this observer (a
      // default signal death runs no `exit` event).
      recordExit(128 + os.constants.signals[name])
      process.off(name, observe)
      process.kill(process.pid, name)
    }
    process.on(name, observe)
  }
  process.on("uncaughtExceptionMonitor", (error: unknown) => {
    crash = (error instanceof Error ? error.message : String(error)).split("\n")[0]
  })
  process.on("exit", recordExit)
}
