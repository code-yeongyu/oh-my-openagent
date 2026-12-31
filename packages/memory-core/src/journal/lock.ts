import { randomUUID } from "node:crypto"
import { closeSync, openSync, statSync } from "../fs/resilient"
import type { Stats } from "../fs/resilient"
import { dirname } from "node:path"

import { getPidLiveness, getProcessStartIdentity } from "../locks"
import { type OsLockAttempt, tryLockExclusive } from "../locks/os-file-lock"
import { startIdentitiesConflict } from "../locks/process-identity"
import { publishJournalLock, readRawIfPresent, removeJournalLockIfMatches, unlinkIfPresent } from "./lock-file"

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

type OwnerPayload = { readonly pid: number; readonly startIdentity: string; readonly nonce?: string }
type KernelLock = "locked" | "busy" | "unavailable"
type DirectoryGuard =
  { readonly kind: "held"; readonly fd: number } | { readonly kind: "busy" } | { readonly kind: "unavailable" }

let ownStartIdentity: string | undefined
let forceDirectoryLockUnavailable = false

/** Test seam to exercise the Windows/flock-less lock-file protocol on POSIX runners (#18124). */
export function setJournalDirectoryLockUnavailableForTests(unavailable: boolean): () => void {
  const previous = forceDirectoryLockUnavailable
  forceDirectoryLockUnavailable = unavailable
  return () => {
    forceDirectoryLockUnavailable = previous
  }
}

function pathStat(lockPath: string): Stats | null {
  try {
    return statSync(lockPath)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

function parseOwner(raw: string): OwnerPayload | null {
  const [pidText, startIdentity, nonce] = raw.trimEnd().split("\n")
  const pid = Number.parseInt(pidText ?? "", 10)
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  return { pid, startIdentity: startIdentity ?? "", ...(nonce ? { nonce } : {}) }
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

function closeQuietly(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // A failed close cannot restore the lock; the fd is no longer used by this contender.
  }
}

async function tryLockDirectory(lockPath: string): Promise<DirectoryGuard> {
  if (forceDirectoryLockUnavailable) return { kind: "unavailable" }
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

async function buildOwnerPayload(): Promise<string> {
  const startIdentity = ownStartIdentity ?? (await getProcessStartIdentity(process.pid)) ?? ""
  if (ownStartIdentity === undefined && startIdentity.length > 0) ownStartIdentity = startIdentity
  return `${process.pid}\n${startIdentity}\n${randomUUID()}\n`
}

/**
 * Reclaims a lock whose owner is provably gone, or a legacy empty lock left behind past the wait
 * window by a crash or older omo. On Windows / flock-less filesystems (#18124), removal is gated
 * by atomic rename-then-inspect so a fresh lock published by a 3rd contender is never deleted.
 */
async function tryReclaimStaleLock(lockPath: string, directoryHeld: boolean): Promise<void> {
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
  if (directoryHeld) {
    if (readRawIfPresent(lockPath) !== snapshot) return
    unlinkIfPresent(lockPath)
    return
  }
  removeJournalLockIfMatches(lockPath, snapshot)
}

function throwIfDeadlinePassed(lockPath: string, deadline: number, signal: AbortSignal | undefined): void {
  signal?.throwIfAborted()
  if (Date.now() >= deadline) throw new JournalLockTimeoutError(lockPath)
}

async function acquireAndRun<T>(lockPath: string, task: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  // Prepare our owner payload before competing so the lock file is never published empty (#18124).
  const payload = await buildOwnerPayload()
  // The acquisition wait is measured from when THIS contender actually gets its turn, so a
  // same-process holder that ran before us on the queue never eats our cross-process budget.
  const deadline = Date.now() + ACQUISITION_WAIT_MS
  for (;;) {
    signal?.throwIfAborted()
    const guard = await tryLockDirectory(lockPath)
    if (guard.kind === "busy") {
      throwIfDeadlinePassed(lockPath, deadline, signal)
      await delay(RETRY_DELAY_MS, signal)
      continue
    }
    try {
      const published = publishJournalLock(lockPath, payload)
      if (!published) {
        if (Date.now() >= deadline) throw new JournalLockTimeoutError(lockPath)
        signal?.throwIfAborted()
        await tryReclaimStaleLock(lockPath, guard.kind === "held")
        throwIfDeadlinePassed(lockPath, deadline, signal)
        await delay(RETRY_DELAY_MS, signal)
        continue
      }
      try {
        signal?.throwIfAborted()
        return await task()
      } finally {
        // The lock file may have been replaced while the task ran: only the one this holder published is removed.
        if (guard.kind !== "held") removeJournalLockIfMatches(lockPath, payload)
        else if (readRawIfPresent(lockPath) === payload) unlinkIfPresent(lockPath)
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
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (queued) reject(signal.reason)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    void run.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}
