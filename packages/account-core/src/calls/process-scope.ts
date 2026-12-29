import { readlink } from "node:fs/promises"

import { getPidLiveness, getProcessStartIdentity } from "@oh-my-opencode/memory-core/process-identity"
import { readRecoveryClock } from "../recovery-clock"

// Who started a custody operation or holds the custody lock, read the one way both use (security design 8.2, decision
// D22-17): the process's start identity and the process-number space its pid belongs to. A reader calls a process gone
// only inside its own space; a pid from another space (a home shared by hosts or containers) proves nothing here.

// Only the boot identity, not the clock reading, is stable for the life of this process.
let bootLookup: Promise<string | null> | undefined
function bootIdentity(): Promise<string | null> {
  return (bootLookup ??= readRecoveryClock().then((clock) => {
    if (clock === null) bootLookup = undefined
    return clock?.bootId ?? null
  }))
}

/** The start identity of `pid`: the boot it started in, then its start time; null when it cannot be read. */
export async function processStart(pid: number): Promise<string | null> {
  const bootId = await bootIdentity()
  if (bootId === null) return null
  const start = await getProcessStartIdentity(pid)
  return start === null ? null : `${bootId}:${start}`
}

async function readScope(): Promise<string | null> {
  const bootId = await bootIdentity()
  if (bootId === null) return null
  if (process.platform !== "linux") return bootId
  const namespace = await readlink("/proc/self/ns/pid").catch(() => undefined)
  const inode = namespace === undefined ? undefined : /\[(\d+)\]/.exec(namespace)?.[1]
  return inode === undefined ? null : `${bootId}:pid-ns:${inode}`
}

let ownScope: Promise<string | null> | undefined
/** The process-number space of this process: on Linux the boot and the pid namespace, on macOS the boot session. */
export const processScope = (): Promise<string | null> => (ownScope ??= readScope())

/** A process named by a record: its pid, and (written since D22-17) its start identity and scope. */
export type NamedProcess = { readonly pid: number; readonly start?: string | null; readonly scope?: string | null }

/**
 * Whether `named` is provably gone, judged by a reader whose own scope is `own`: "gone" when its scope is the reader's
 * and its pid is absent or now names a process that started at another time; "elsewhere" when it was written in another
 * scope; "unknown" when a scope or start identity needed for the judgement could not be read (written as null, or the
 * reader's own): neither is proof of anything, so nobody calls it gone (decision D22-20). A record from before D22-17
 * (no scope field at all) keeps the pid-only reading.
 */
export async function processState(
  named: NamedProcess,
  own: string | null,
  startOf: (pid: number) => Promise<string | null> = processStart,
): Promise<"gone" | "alive" | "elsewhere" | "unknown"> {
  if (named.scope === undefined) return (await legacyGone(named)) ? "gone" : "alive"
  if (named.scope === null || own === null) return "unknown"
  if (own !== named.scope) return "elsewhere"
  if (getPidLiveness(named.pid) === "dead") return "gone"
  if (named.start === undefined || named.start === null) return "unknown"
  const now = await startOf(named.pid)
  if (now === null) return "unknown"
  return now === named.start ? "alive" : "gone"
}

async function legacyGone(named: NamedProcess): Promise<boolean> {
  if (getPidLiveness(named.pid) === "dead") return true
  if (named.start === undefined || named.start === null) return false
  const now = await processStart(named.pid)
  return now !== null && now !== named.start
}
