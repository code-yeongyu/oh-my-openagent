import { randomUUID } from "node:crypto"
import { closeSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "../fs/resilient"

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

const LINK_FALLBACK_ERRORS = new Set(["EACCES", "EPERM", "ENOTSUP"])

function isWindowsSharingError(error: unknown): boolean {
  if (process.platform !== "win32") return false
  const code = errorCode(error)
  return code === "EBUSY" || code === "EPERM" || code === "EACCES"
}

export function readRawIfPresent(path: string): string | null {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

export function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
}

function writeAllSync(fd: number, payload: Buffer): void {
  let offset = 0
  while (offset < payload.length) {
    const written = writeSync(fd, payload, offset, payload.length - offset)
    if (written <= 0) throw new Error(`fs write made no progress at offset ${offset}`)
    offset += written
  }
}

export interface JournalLockFileOps {
  readonly linkSync?: typeof linkSync
  readonly renameSync?: typeof renameSync
  readonly unlinkSync?: typeof unlinkSync
  readonly isSharingError?: (error: unknown) => boolean
}

let testOps: JournalLockFileOps = {}

/** Test seam for exercising Windows-style link/rename/sharing races deterministically. */
export function setJournalLockFileOpsForTests(ops: JournalLockFileOps | undefined): () => void {
  const previous = testOps
  testOps = ops ?? {}
  return () => {
    testOps = previous
  }
}

/**
 * Publishes `payload` atomically at `lockPath` via a private candidate file + hard link (#18124).
 * The lock file is never visible empty on disk, and the link fails with EEXIST if another contender
 * already holds it. Falls back to O_CREAT|O_EXCL only on filesystems that refuse hard links.
 */
export function publishJournalLock(lockPath: string, payload: string): boolean {
  const candidatePath = `${lockPath}.candidate-${process.pid}-${randomUUID()}`
  const bytes = Buffer.from(payload, "utf8")
  const fd = openSync(candidatePath, "wx", 0o600)
  try {
    try {
      writeAllSync(fd, bytes)
    } finally {
      closeSync(fd)
    }
    try {
      ;(testOps.linkSync ?? linkSync)(candidatePath, lockPath)
      return true
    } catch (error) {
      const code = errorCode(error)
      if (code === "EEXIST") return false
      if (code !== undefined && LINK_FALLBACK_ERRORS.has(code)) {
        return publishExclusiveFallback(lockPath, bytes)
      }
      throw error
    }
  } finally {
    unlinkQuietly(candidatePath)
  }
}

function publishExclusiveFallback(lockPath: string, bytes: Buffer): boolean {
  let fd: number
  try {
    fd = openSync(lockPath, "wx", 0o600)
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false
    throw error
  }
  try {
    writeAllSync(fd, bytes)
    return true
  } catch (error) {
    closeSync(fd)
    unlinkQuietly(lockPath)
    throw error
  } finally {
    try {
      closeSync(fd)
    } catch {
      // Already closed on error path.
    }
  }
}

function unlinkQuietly(target: string): void {
  try {
    ;(testOps.unlinkSync ?? unlinkSync)(target)
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT" || (testOps.isSharingError ?? isWindowsSharingError)(error)) return
    throw error
  }
}

/**
 * Atomically removes `lockPath` ONLY if its exact bytes equal `expectedRaw` (#18124).
 * Uses rename-then-inspect so a 3rd contender that published a fresh lock between inspection and
 * deletion is restored via link instead of being silently unlinked.
 */
export function removeJournalLockIfMatches(lockPath: string, expectedRaw: string): boolean {
  const tombstonePath = `${lockPath}.reaping-${process.pid}-${randomUUID()}`
  try {
    ;(testOps.renameSync ?? renameSync)(lockPath, tombstonePath)
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT" || (testOps.isSharingError ?? isWindowsSharingError)(error)) return false
    throw error
  }
  const moved = readRawIfPresent(tombstonePath)
  if (moved === null) return true
  if (moved === expectedRaw) {
    unlinkQuietly(tombstonePath)
    return true
  }
  try {
    ;(testOps.linkSync ?? linkSync)(tombstonePath, lockPath)
  } catch (error) {
    const code = errorCode(error)
    if (code !== "EEXIST" && code !== "ENOENT") {
      unlinkQuietly(tombstonePath)
      throw error
    }
  }
  unlinkQuietly(tombstonePath)
  return false
}
