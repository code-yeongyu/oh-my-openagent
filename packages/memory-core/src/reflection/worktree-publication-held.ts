import { cannotLink } from "../fs/exclusive-copy"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { existsSync, link, open, rename, stat, unlink, writeFile } from "../fs/resilient"
import { syncDirectory } from "../git/path-state-files"
import { commitTree } from "../git/private-tree"
import { replaceEntries } from "./completion-dream-index"
import type { PublicationTarget } from "./worktree-publication-files"
import type { Kept } from "./worktree-publication-rescue"
import type { RecordOnDisk } from "./worktree-publication-index"

export async function sync(path: string, inherit?: string) {
  const file = await open(path, "r+")
  try {
    // A same-size edit may arrive after read-tree. Keep Git checking entries
    // from the original index timestamp second, even on a coarse filesystem.
    if (inherit) {
      const seconds = Math.floor((await stat(inherit)).mtimeMs / 1000)
      await file.utimes(seconds, seconds)
    }
    await file.sync()
  } finally {
    await file.close()
  }
}

export async function saveRecord(tree: PublicationTarget, marker: string, record: RecordOnDisk) {
  const temporary = marker + "." + randomUUID()
  await writeFile(temporary, JSON.stringify(record), { flag: "wx" })
  tree.afterPublicationWrite?.()
  await sync(temporary)
  if (record.child || record.exclusive || record.blocked) await rename(temporary, marker)
  else {
    try {
      await link(temporary, marker)
    } catch (error) {
      // Only the memory writer owns this marker. Never replace a pending save.
      if (!cannotLink(error) || existsSync(marker)) throw error
      await rename(temporary, marker)
      await syncDirectory(dirname(marker))
      tree.afterPublicationWrite?.()
      return
    }
    tree.afterPublicationWrite?.()
    await unlink(temporary)
  }
  await syncDirectory(dirname(marker))
  tree.afterPublicationWrite?.()
}

// A held second pass keeps its input, including lines added by the first pass.
// All blobs were computed from the two Git trees before taking the lock.
export async function keepFiles(tree: PublicationTarget, index: string, record: RecordOnDisk, patch: Kept) {
  const prepared = join(dirname(index), record.prepared)
  const file = "omo-index-" + randomUUID()
  const indexFile = join(dirname(index), file)
  const run = async (argv: readonly string[], options?: { stdin?: string }) => {
    const result = await tree.exec.run(argv, { cwd: tree.parent.dir, indexFile, timeoutMs: 30000, ...options })
    if (result.code !== 0) throw new Error(result.stderr)
    tree.afterPublicationWrite?.()
    return result.stdout.trim()
  }
  const build = await tree.exec.run(
    ["read-tree", "-i", "-m", "--index-output=" + indexFile, record.commit, record.commit],
    { cwd: tree.parent.dir, indexFile: prepared, timeoutMs: 30000 },
  )
  if (build.code !== 0) throw new Error(build.stderr)
  tree.afterPublicationWrite?.()
  await replaceEntries(run, patch, record.commit.length)
  const child = await commitTree(
    run,
    await run(["write-tree"]),
    [record.commit],
    "Keep notes changed during memory publication",
  )
  await sync(indexFile, prepared)
  return { ...record, child, file }
}
