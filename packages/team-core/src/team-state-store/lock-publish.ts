import { randomUUID } from "node:crypto"
import { access, link, open, unlink } from "node:fs/promises"
import { dirname } from "node:path"

import {
  errorCode,
  forgetLockRecord,
  isPathAbsenceError,
  markLockRecordReleased,
  markLockRecordHeld,
} from "./lock-record"

type LockOpenErrorDeps = {
  readonly access?: typeof access
  readonly platform?: NodeJS.Platform
}

export type LockPublishDeps = LockOpenErrorDeps & {
  readonly beforeRecordWrite?: () => Promise<void>
  readonly link?: typeof link
  readonly unlink?: typeof unlink
  readonly open?: typeof open
}

async function pathMayExist(path: string, deps: LockOpenErrorDeps = {}): Promise<boolean> {
  const accessPath = deps.access ?? access
  try {
    await accessPath(path)
    return true
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return !isPathAbsenceError(error)
  }
}

export async function assertRetryableLockOpenError(
  lockPath: string,
  error: unknown,
  deps?: LockOpenErrorDeps,
): Promise<void> {
  const code = errorCode(error)
  if (code === "EEXIST") return
  if (code === "EPERM") {
    if (await pathMayExist(lockPath, deps)) return
    if ((deps?.platform ?? process.platform) === "win32" && (await pathMayExist(dirname(lockPath), deps))) return
  }
  throw error
}

/**
 * Publishes a complete record atomically. The temp file is in the lock directory, so the hard
 * link either exposes the entire record or leaves no lock path for contenders to observe.
 *
 * No fsync: contenders read the record through the shared page cache, so durability adds
 * nothing to exclusion, and FlushFileBuffers under Windows disk load cost seconds per acquire
 * (#9030). A record torn by an OS crash is reclaimed by age (see isLockRecordStale).
 */
export async function publishLockRecord(
  lockPath: string,
  record: string,
  deps: LockPublishDeps = {},
): Promise<boolean> {
  markLockRecordHeld(record)
  const tempPath = lockPath + ".tmp." + randomUUID()
  const openFile = deps.open ?? open
  const linkFile = deps.link ?? link
  const unlinkFile = deps.unlink ?? unlink
  let fileHandle: Awaited<ReturnType<typeof open>> | undefined

  try {
    fileHandle = await openFile(tempPath, "wx")
    await deps.beforeRecordWrite?.()
    await fileHandle.writeFile(record)
    await fileHandle.close()
    fileHandle = undefined
    await linkFile(tempPath, lockPath)
    return true
  } catch (error) {
    if (fileHandle !== undefined) await fileHandle.close().catch(() => undefined)
    await unlinkFile(tempPath).catch(() => undefined)
    markLockRecordReleased(record)
    forgetLockRecord(record)
    await assertRetryableLockOpenError(lockPath, error, deps)
    return false
  } finally {
    await unlinkFile(tempPath).catch(() => undefined)
  }
}
