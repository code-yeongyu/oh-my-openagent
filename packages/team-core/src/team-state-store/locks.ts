import { randomUUID } from "node:crypto"
import { open, rename, rm } from "node:fs/promises"

import { tolerantFsync } from "../tolerant-fsync"
import { createLockLease, type LockLease } from "./lock-lease"
import { publishLockRecord } from "./lock-publish"
import { removeLockRecordIfUnchanged, type LockReclaimDeps, type LockReclaimOutcome } from "./lock-reclaim"
import {
  buildLockRecord,
  forgetLockRecord,
  isLockRecordStale,
  type LockHolder,
  markLockRecordReleased,
  parseLockHolder,
  readLockRecord,
} from "./lock-record"

export type { LockHolder } from "./lock-record"

/**
 * The lock stayed held for the whole wait. `holder` is the record seen at the moment the wait ran out (null when it
 * was gone or unreadable), so a caller can name who holds the lock instead of reporting an unexplained failure.
 */
export class LockWaitTimeoutError extends Error {
  constructor(
    readonly lockPath: string,
    readonly holder: LockHolder | null,
  ) {
    super(`Timed out acquiring lock: ${lockPath}`)
    this.name = "LockWaitTimeoutError"
  }
}

export { type LockLease, LockLeaseLostError } from "./lock-lease"
export { assertRetryableLockOpenError } from "./lock-publish"
export { lockOwnerInstanceId } from "./lock-record"

/** The time a lock wait is measured on and sleeps through; the real clock unless a caller injects one. */
export type LockClock = { readonly now: () => number; readonly sleep: (ms: number) => Promise<void> }

type LockOptions = {
  staleAfterMs?: number
  ownerTag?: string
  clock?: LockClock
}

type AtomicWriteDeps = {
  open?: typeof open
  rename?: typeof rename
  rm?: typeof rm
}

const LOCK_RETRY_MS = 50
const LOCK_WAIT_TIMEOUT_MS = 15_000
const DEFAULT_STALE_AFTER_MS = 300_000

const REAL_CLOCK: LockClock = {
  now: Date.now,
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms)
    }),
}

async function acquireLock(
  lockPath: string,
  ownerTag: string,
  staleAfterMs: number,
  clock: LockClock,
): Promise<string> {
  const startedAt = clock.now()
  for (;;) {
    if (clock.now() - startedAt > LOCK_WAIT_TIMEOUT_MS) {
      const observed = await readLockRecord(lockPath)
      throw new LockWaitTimeoutError(lockPath, observed === null ? null : parseLockHolder(observed.content))
    }

    const record = await buildLockRecord(ownerTag)
    if (await publishLockRecord(lockPath, record)) return record

    const outcome = await reapStaleLock(lockPath, staleAfterMs)
    if (outcome === "removed" || outcome === "absent") continue
    await clock.sleep(LOCK_RETRY_MS)
  }
}

export async function withLock<T>(
  lockPath: string,
  fn: (lease: LockLease) => Promise<T>,
  opts?: LockOptions,
): Promise<T> {
  const staleAfterMs = opts?.staleAfterMs ?? DEFAULT_STALE_AFTER_MS
  const ownerTag = opts?.ownerTag ?? "owner"

  const record = await acquireLock(lockPath, ownerTag, staleAfterMs, opts?.clock ?? REAL_CLOCK)

  try {
    return await fn(createLockLease(lockPath, record, ownerTag, { staleAfterMs }))
  } finally {
    // Once released, the record counts as stale for this process, so a failed unlink leaves a
    // leftover that the next acquire reclaims instead of a lock nobody can ever take again.
    markLockRecordReleased(record)
    const outcome = await removeLockRecordIfUnchanged(lockPath, record, staleAfterMs)
    if (outcome === "removed" || outcome === "absent" || outcome === "changed") forgetLockRecord(record)
  }
}

export async function detectStaleLock(lockPath: string, staleAfterMs: number): Promise<boolean> {
  const observed = await readLockRecord(lockPath)
  return observed !== null && (await isLockRecordStale(observed, staleAfterMs))
}

export async function reapStaleLock(
  lockPath: string,
  staleAfterMs: number = DEFAULT_STALE_AFTER_MS,
  deps: LockReclaimDeps = {},
): Promise<LockReclaimOutcome> {
  const observed = await readLockRecord(lockPath)
  if (observed === null) return "absent"
  if (!(await isLockRecordStale(observed, staleAfterMs))) return "changed"
  return await removeLockRecordIfUnchanged(lockPath, observed.content, staleAfterMs, deps)
}

export async function atomicWrite(
  filePath: string,
  content: string | Buffer,
  deps: AtomicWriteDeps = {},
): Promise<void> {
  const tmpPath = `${filePath}.tmp.${randomUUID()}`
  const openFile = deps.open ?? open
  const renameFile = deps.rename ?? rename
  const removeFile = deps.rm ?? rm

  try {
    const fileHandle = await openFile(tmpPath, "wx")
    try {
      await fileHandle.writeFile(content)
      await tolerantFsync(fileHandle, `atomicWrite:${filePath}`)
    } finally {
      await fileHandle.close()
    }
    await renameFile(tmpPath, filePath)
  } catch (error) {
    await removeFile(tmpPath, { force: true })
    throw error
  }
}
