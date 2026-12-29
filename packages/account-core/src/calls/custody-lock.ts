import { randomUUID } from "node:crypto"
import { link, open, readFile, stat, unlink } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"

import type { LockClock } from "@oh-my-opencode/team-core/team-state-store/locks"

import { type NamedProcess, processScope, processStart, processState } from "./process-scope"

// The custody log's own lock (security design 8.2, decision D22-17; reviews 6065710236 N1 and N4, 6066498814 Y2,
// 6067451001 L1, 6067671766 L3): every append and the recovery step take it, so a prune never drops a record appended
// while it ran and two recoveries never close one operation twice. It is a file beside the log, created whole (written
// aside, then linked into place) naming its holder by pid, start identity and scope. It is broken only:
// - when that holder is proven gone in this reader's own scope (process-scope.ts),
// - when it was written in another scope, or its holder's scope or start identity could not be read (unknown), and it is
//   older than FOREIGN_SCOPE_BREAK_AGE_MS (a hold lasts milliseconds), or
// - when it names no holder (a crash inside the take) and is older than HOLDERLESS_BREAK_AGE_MS.
// A live holder in this scope is never broken. A wait ends after PATIENCE_MS of its own retries with the holder unchanged,
// and never later than WAIT_CAP_MS on the clock: a holder that stays costs one patience, a queue that keeps moving is not
// starved, and a stall of this whole process (a loaded Windows runner, #16623) is not counted as the holder staying.

const PATIENCE_MS = 2000
const WAIT_CAP_MS = 6000
const RETRY_MS = 5
/** A lock that names no holder (a crash inside the take): broken past this age. */
export const HOLDERLESS_BREAK_AGE_MS = 5000
/** A lock whose holder is in another process-number space, which this reader cannot judge: broken past this age. */
export const FOREIGN_SCOPE_BREAK_AGE_MS = 60_000

export type LockWait = { readonly patienceMs: number; readonly capMs: number }
export type { LockClock } from "@oh-my-opencode/team-core/team-state-store/locks"
export const DEFAULT_WAIT: LockWait = { patienceMs: PATIENCE_MS, capMs: WAIT_CAP_MS }
/** One attempt, no waiting: for a step that may be skipped while another call holds the lock. */
export const NO_WAIT: LockWait = { patienceMs: 0, capMs: 0 }

function holderOf(text: string): NamedProcess | undefined {
  try {
    const value = JSON.parse(text) as { pid?: unknown; start?: unknown; scope?: unknown }
    if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0) return undefined
    return {
      pid: value.pid,
      start: typeof value.start === "string" ? value.start : null,
      ...("scope" in value ? { scope: typeof value.scope === "string" ? value.scope : null } : {}),
    }
  } catch {
    return undefined
  }
}

const readHolder = (path: string) => readFile(path, "utf8").catch(() => undefined)
/** Whether `path` is gone: removed here, or already absent. */
const drop = (path: string) =>
  unlink(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  )

async function breakable(path: string, text: string | undefined): Promise<boolean> {
  if (text === undefined) return false
  const holder = holderOf(text)
  if (holder !== undefined) {
    const state = await processState(holder, await processScope())
    if (state === "gone") return true
    if (state === "alive") return false
  }
  const held = await stat(path).catch(() => undefined)
  return (
    held !== undefined && Date.now() - held.mtimeMs > (holder ? FOREIGN_SCOPE_BREAK_AGE_MS : HOLDERLESS_BREAK_AGE_MS)
  )
}

// Breakers are serialized by a second lock beside the first. Under it, the lock is judged again and removed: no taker can
// create the lock meanwhile (it exists until removed) and no other breaker can remove it, so a lock taken by a live
// waiter is never the one removed. A break lock is removed by the same judgement.
async function breakIfBreakable(lockPath: string, seen: string | undefined): Promise<boolean> {
  if (!(await breakable(lockPath, seen))) return false
  const breakPath = `${lockPath}.break`
  if (!(await take(breakPath))) {
    if (await breakable(breakPath, await readHolder(breakPath))) await drop(breakPath)
    return false
  }
  try {
    if (!(await breakable(lockPath, await readHolder(lockPath)))) return false
    // A lock that cannot be removed is still held: the waiter counts a retry instead of starting over.
    return await drop(lockPath)
  } finally {
    await drop(breakPath)
  }
}

async function take(lockPath: string): Promise<boolean> {
  // Distinguish two acquisitions by the same process when measuring queue progress.
  const acquisition = randomUUID()
  const staged = `${lockPath}.${acquisition}.taking`
  const [start, scope] = await Promise.all([processStart(process.pid), processScope()])
  const handle = await open(staged, "wx", 0o600)
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, start, scope, acquisition }))
  } finally {
    await handle.close()
  }
  try {
    await link(staged, lockPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    return false
  } finally {
    await drop(staged)
  }
}

/** Runs `action` holding the log's lock, or answers undefined when `wait` ran out first. */
export async function withCustodyLock<T>(
  logPath: string,
  action: () => Promise<T>,
  wait: LockWait = DEFAULT_WAIT,
  clock?: LockClock,
): Promise<T | undefined> {
  const lockPath = `${logPath}.lock`
  const t = clock?.now ?? Date.now
  const started = t()
  let holder: string | undefined
  // Patience is the time this waiter spent retrying, RETRY_MS per retry; the clock bounds only the whole wait.
  let retried = 0
  let changed = 0
  for (;;) {
    let seen = await readHolder(lockPath)
    // Another waiter won the free lock and, when its hold is short, released it before this read: the lock is absent
    // again, so the holder text alone never changes while the queue keeps moving and the waiter would give up after one
    // patience (#16323). A lock gone again after a lost take is that move. A lock that exists but cannot be read is not.
    let moved = false
    if (seen === undefined) {
      if (await take(lockPath)) break
      seen = await readFile(lockPath, "utf8").catch((error: unknown) => {
        moved = (error as NodeJS.ErrnoException).code === "ENOENT"
        return undefined
      })
    }
    if (await breakIfBreakable(lockPath, seen)) continue
    if (moved || seen !== holder) {
      holder = seen
      changed = retried
    }
    if (retried - changed >= wait.patienceMs || t() - started >= wait.capMs) return undefined
    await (clock?.sleep ?? delay)(RETRY_MS)
    retried += RETRY_MS
  }
  try {
    return await action()
  } finally {
    await drop(lockPath)
  }
}
