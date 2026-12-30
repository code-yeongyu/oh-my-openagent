import { closeSync, fstatSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "../fs/resilient"
import type { Stats } from "../fs/resilient"
import { dirname } from "node:path"

import { getPidLiveness, getProcessStartIdentity } from "../locks"
import { type OsLockAttempt, tryLockExclusive } from "../locks/os-file-lock"
import { startIdentitiesConflict } from "../locks/process-identity"

export type JournalLock = <T>(lockPath: string, task: () => Promise<T>, signal?: AbortSignal) => Promise<T>

/**
 * Thrown when acquiring a transcript journal lock takes longer than the acquisition wait.
 * Replaces the raw EEXIST that used to escape through the extension event surface: callers
 * that treat journal writes as best-effort (the agent_settled reconcile) catch this and
 * degrade to a no-op so a contended lock never surfaces as an extension error.
 */
export class JournalLockTimeoutError extends Error {
  readonly retriable = true

  constructor(readonly lockPath: string) {
    super(`Timed out acquiring transcript journal lock: ${lockPath}`)
    this.name = "JournalLockTimeoutError"
  }
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, milliseconds)
    const onAbort = (): void => finish(signal?.reason ?? new DOMException("The operation was aborted", "AbortError"))
    signal?.addEventListener("abort", onAbort, { once: true })
    function finish(error?: unknown): void {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (error === undefined) resolve()
      else reject(error)
    }
  })
}

/** How long a contender waits for another process's lock, measured with Date.now() from its own turn. */
export const ACQUISITION_WAIT_MS = 5_000
const RETRY_DELAY_MS = 10

type OwnerPayload = { readonly pid: number; readonly startIdentity: string }
type KernelLock = "locked" | "busy" | "unavailable"
type DirectoryGuard =
  { readonly kind: "held"; readonly fd: number } | { readonly kind: "busy" } | { readonly kind: "unavailable" }

let ownStartIdentity: string | undefined

function pathStat(lockPath: string): Stats | null {
  try {
    return statSync(lockPath)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

function readRawIfPresent(path: string): string | null {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

function parseOwner(raw: string): OwnerPayload | null {
  const [pidText, startIdentity] = raw.trimEnd().split("\n")
  const pid = Number.parseInt(pidText ?? "", 10)
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  return { pid, startIdentity: startIdentity ?? "" }
}

async function isOwnerDead(owner: OwnerPayload): Promise<boolean> {
  const liveness = getPidLiveness(owner.pid)
  if (liveness === "dead") return true
  if (liveness === "unknown" || owner.startIdentity.length === 0 || owner.startIdentity === "unavailable") return false
  const actual = await getProcessStartIdentity(owner.pid)
  return actual !== null && actual !== "unavailable" && startIdentitiesConflict(owner.startIdentity, actual)
}

function kernelLock(attempt: OsLockAttempt): KernelLock {
  if (attempt.kind === "acquired") return "locked"
  if (attempt.kind === "busy") return "busy"
  return "unavailable"
}

function unlinkIfPresent(lockPath: string): void {
  try {
    unlinkSync(lockPath)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // A failed close cannot restore the lock; the fd is no longer used by this contender.
  }
}

async function tryLockDirectory(lockPath: string): Promise<DirectoryGuard> {
  let fd: number
  try {
    fd = openSync(dirname(lockPath), "r", 0o600)
  } catch {
    return { kind: "unavailable" }
  }
  const outcome = kernelLock(await tryLockExclusive(fd))
  if (outcome === "locked") return { kind: "held", fd }
  closeQuietly(fd)
  return outcome === "busy" ? { kind: "busy" } : { kind: "unavailable" }
}

function discardCreated(lockPath: string, fd: number): void {
  let linked = false
  try {
    linked = fstatSync(fd).nlink > 0
  } catch {
    linked = false
  }
  closeQuietly(fd)
  if (linked) unlinkIfPresent(lockPath)
}

async function writeOwner(lockPath: string, fd: number): Promise<void> {
  try {
    const startIdentity = ownStartIdentity ?? (await getProcessStartIdentity(process.pid)) ?? ""
    if (ownStartIdentity === undefined && startIdentity.length > 0) ownStartIdentity = startIdentity
    const payload = Buffer.from(`${process.pid}\n${startIdentity}\n`, "utf8")
    let offset = 0
    while (offset < payload.length) {
      const written = writeSync(fd, payload, offset, payload.length - offset)
      if (written <= 0) throw new Error(`fs write made no progress at offset ${offset}`)
      offset += written
    }
  } catch (error) {
    discardCreated(lockPath, fd)
    throw error
  }
}

/**
 * Best-effort reclaim of a lock whose owner is provably gone. A dead pid (ESRCH) or a live
 * pid whose recorded start identity no longer matches (pid reuse) is reclaimed; a payload-free
 * file older than the acquisition wait is reclaimed as an artifact of a creator that died
 * between open and write. New contenders hold the directory kernel lock while judging and
 * removing it; old processes and flock-less filesystems keep the read-recheck fallback.
 */
async function tryReclaimStaleLock(lockPath: string): Promise<void> {
  const snapshot = readRawIfPresent(lockPath)
  if (snapshot === null) return
  const current = pathStat(lockPath)
  if (current === null) return
  const owner = parseOwner(snapshot)
  if (owner !== null) {
    if (!(await isOwnerDead(owner))) return
  } else if (Date.now() - current.mtimeMs <= ACQUISITION_WAIT_MS) {
    return
  }
  if (readRawIfPresent(lockPath) !== snapshot) return
  unlinkIfPresent(lockPath)
}

function throwIfDeadlinePassed(lockPath: string, deadline: number, signal: AbortSignal | undefined): void {
  signal?.throwIfAborted()
  if (Date.now() >= deadline) throw new JournalLockTimeoutError(lockPath)
}

async function acquireAndRun<T>(lockPath: string, task: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  // The acquisition wait is measured from when THIS contender actually gets its turn, so a
  // same-process holder that ran before us on the queue never eats our cross-process budget.
  const deadline = Date.now() + ACQUISITION_WAIT_MS
  for (;;) {
    // Abort before acquisition leaves no lock file behind (IC-11), so a drain that already
    // returned never creates and deletes state.lock behind the caller's back.
    signal?.throwIfAborted()
    const guard = await tryLockDirectory(lockPath)
    if (guard.kind === "busy") {
      throwIfDeadlinePassed(lockPath, deadline, signal)
      await delay(RETRY_DELAY_MS, signal)
      continue
    }
    try {
      let fd: number
      try {
        fd = openSync(lockPath, "wx", 0o600)
      } catch (error) {
        if (errorCode(error) !== "EEXIST" || Date.now() >= deadline) {
          throw new JournalLockTimeoutError(lockPath)
        }
        signal?.throwIfAborted()
        await tryReclaimStaleLock(lockPath)
        throwIfDeadlinePassed(lockPath, deadline, signal)
        await delay(RETRY_DELAY_MS, signal)
        continue
      }
      await writeOwner(lockPath, fd)
      if (guard.kind === "unavailable" && fstatSync(fd).nlink === 0) {
        closeQuietly(fd)
        throwIfDeadlinePassed(lockPath, deadline, signal)
        await delay(RETRY_DELAY_MS, signal)
        continue
      }
      try {
        signal?.throwIfAborted()
        return await task()
      } finally {
        let stillLinked = false
        try {
          stillLinked = fstatSync(fd).nlink > 0
        } catch {
          stillLinked = false
        }
        closeQuietly(fd)
        if (stillLinked) unlinkIfPresent(lockPath)
      }
    } finally {
      if (guard.kind === "held") closeQuietly(guard.fd)
    }
  }
}

/** Per-lockPath FIFO that serializes acquisitions from THIS process so overlapping journal work never fights itself for the file; cross-process contention stays arbitrated by the file lock bounded by the acquisition wait. */
const queueTails = new Map<string, Promise<void>>()

export const withLocalJournalLock: JournalLock = (lockPath, task, signal) => {
  const previous = queueTails.get(lockPath) ?? Promise.resolve()
  let queued = true
  const run = previous
    .catch(() => undefined)
    .then(() => {
      queued = false
      signal?.throwIfAborted()
      return acquireAndRun(lockPath, task, signal)
    })
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  queueTails.set(lockPath, tail)
  void tail.then(() => {
    if (queueTails.get(lockPath) === tail) queueTails.delete(lockPath)
  })
  if (signal === undefined) return run
  // Cancelling a queued caller must release its wait, not the FIFO barrier: later callers
  // still wait for the actual holder, and this entry checks cancellation before acquisition.
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (queued) reject(signal.reason)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    void run.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}
