import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { mkdir, readFile, rename, rm, writeFile } from "../fs/resilient"
import type { GitMemoryRepo } from "../git"
import { syncJournalDirectory } from "../journal/fsync"
import { createLockRecord, noticeLockPath, withLock } from "../locks"
import { episodes, groupNotices, type Episode } from "./episodes"
import { readLedger } from "./ledger"

interface NoticeDelivery {
  noticesDir: string
  locksDir: string
  threshold?: number
  /** Return the episodes actually displayed in this notice. */
  tell(group: readonly Episode[]): readonly Episode[] | Promise<readonly Episode[]>
}

async function announced(path: string): Promise<Set<string>> {
  try {
    const keys: unknown = JSON.parse(await readFile(path, "utf8"))
    if (!Array.isArray(keys) || !keys.every((key) => typeof key === "string"))
      throw new Error("Invalid agreement episodes")
    return new Set(keys)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Set()
    throw error
  }
}

async function publish(directory: string, path: string, keys: Set<string>) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = path + ".tmp-" + randomUUID()
  try {
    await writeFile(temporary, JSON.stringify([...keys]) + "\n", { flag: "wx", flush: true, mode: 0o600 })
    await rename(temporary, path)
    await syncJournalDirectory(directory)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function deliverAgreementNotices(repo: GitMemoryRepo, options: NoticeDelivery): Promise<void> {
  const { noticesDir, locksDir, threshold, tell } = options
  const path = join(noticesDir, "agreement-episodes.json")
  await mkdir(locksDir, { recursive: true, mode: 0o700 })
  await withLock(
    noticeLockPath(locksDir),
    await createLockRecord("agreement episodes"),
    async () => {
      const sent = await announced(path)
      const view = await readLedger(repo, "HEAD", { threshold })
      const groups = groupNotices(episodes(view).filter((episode) => !sent.has(episode.key)))
      for (const group of groups) {
        const told = new Set((await tell(group)).map((episode) => episode.key))
        const size = sent.size
        for (const episode of group) if (told.has(episode.key)) sent.add(episode.key)
        if (sent.size !== size) await publish(noticesDir, path, sent)
      }
    },
    { waitTimeoutMs: 2000 },
  )
}
