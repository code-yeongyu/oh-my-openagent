import { dirname, join } from "node:path"
import { cannotLink } from "../fs/exclusive-copy"
import { link, open, rm, writeHandleAll } from "../fs/resilient"
import { fileIdentity } from "../git/git-dir"
import { errorCode, syncDirectory } from "../git/path-state-files"
import type { IndexLockRetry } from "./worktree-integration-git"
import type { PublicationTarget } from "./worktree-publication-files"
import { saveRecord } from "./worktree-publication-held"
import { publicationMarker, type RecordOnDisk } from "./worktree-publication-index"

async function copyLock(tree: PublicationTarget, lock: string, record: RecordOnDisk, data: Buffer) {
  const marker = publicationMarker(tree)
  if (!record.exclusive) {
    record.exclusive = "creating"
    await saveRecord(tree, marker, record)
  }
  const handle = await open(lock, "wx", 0o600).catch((error: unknown) => {
    if (errorCode(error) === "EACCES") throw new Error("EACCES opening " + lock, { cause: error })
    throw error
  })
  try {
    tree.afterPublicationWrite?.()
    record.exclusive = fileIdentity(await handle.stat({ bigint: true }))
    await saveRecord(tree, marker, record)
    await writeHandleAll(handle, data)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function acquire(
  tree: PublicationTarget,
  index: string,
  record: RecordOnDisk,
  data: Buffer,
  retry: IndexLockRetry,
) {
  const lock = index + ".lock"
  const dir = dirname(index)
  for (let n = 1; ; n++) {
    try {
      if (!record.exclusive) {
        try {
          await link(join(dir, record.prepared), lock)
        } catch (error) {
          if (!cannotLink(error)) throw error
          await copyLock(tree, lock, record, data)
        }
      } else await copyLock(tree, lock, record, data)
      await rm(join(dir, "omo-unverified-index"), { force: true })
      await syncDirectory(dir)
      return true
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error
      if (n >= retry.attempts) return false
      await retry.sleep(n * retry.delayMs)
    }
  }
}
