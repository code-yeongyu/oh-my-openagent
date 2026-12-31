import { randomUUID } from "node:crypto"
import { dirname, join, resolve } from "node:path"
import { existsSync, link, lstat, readFile, rename, rm, unlink, writeFile } from "../fs/resilient"
import { errorCode, syncDirectory } from "../git/path-state-files"
import { compareAndSwapHead } from "../git/private-tree"
import { NO_AUTO_MAINTENANCE } from "../git/no-auto-maintenance"
import { isPreparedIndex } from "../git/git-dir"
import { withStrandedGitLockRecovery } from "../git/repo-lock-sweep"
import type { PublicationVeto } from "./worktree-integration"
import { gitOrThrow, type IndexLockRetry } from "./worktree-integration-git"
import { removeAbandonedFiles } from "./worktree-publication-prepare"
import { keepFiles, saveRecord, sync } from "./worktree-publication-held"
import type { Kept } from "./worktree-publication-rescue"
import { hashBytes, type PublicationTarget } from "./worktree-publication-files"

export interface Publication {
  head: string
  commit: string
  folder: string
  owned?: boolean
}

export interface RecordOnDisk extends Publication {
  prepared: string
  child?: string
  file?: string
  size: number
  hash: string
}

export const publicationMarker = (tree: PublicationTarget) =>
  join(dirname(tree.commonConfigPath), "omo-reflection-publication")

export async function indexPath(tree: PublicationTarget) {
  const dir = tree.parent.dir
  const result = await gitOrThrow(tree.exec, dir, ["rev-parse", "--git-path", "index"])
  return resolve(dir, result.stdout.trimEnd())
}

export async function lockState(index: string, record: RecordOnDisk) {
  const lock = index + ".lock"
  const info = await lstat(lock, { bigint: true }).catch((error: unknown) => {
    if (errorCode(error) !== "ENOENT") throw error
  })
  if (!info) return "absent"
  if (!isPreparedIndex(index, record.prepared)) return "foreign"
  if (info.size !== BigInt(record.size) || hashBytes(await readFile(lock)) !== record.hash)
    throw new Error("Damaged prepared index")
  return "ours"
}

async function acquire(index: string, prepared: string, retry: IndexLockRetry) {
  const lock = index + ".lock"
  for (let n = 1; ; n++) {
    try {
      await link(prepared, lock)
      await syncDirectory(dirname(index))
      return true
    } catch (error) {
      if (["EPERM", "ENOSYS", "EOPNOTSUPP", "ENOTSUP", "EXDEV"].includes(errorCode(error) ?? "")) return "unsupported"
      if (errorCode(error) !== "EEXIST") throw error
      if (n >= retry.attempts) return false
      await retry.sleep(n * retry.delayMs)
    }
  }
}

export async function closePublication(tree: PublicationTarget, index: string, record: RecordOnDisk) {
  const merge = join(dirname(index), "MERGE_HEAD")
  if (!record.owned && existsSync(merge)) {
    await writeFile(join(dirname(index), "omo-interrupted-merge"), await readFile(merge))
    tree.afterPublicationWrite?.()
  }
  await unlink(publicationMarker(tree))
  tree.afterPublicationWrite?.()
  if (record.file) await rm(join(dirname(index), record.file), { force: true })
  await rm(join(dirname(index), record.prepared), { force: true })
  tree.afterPublicationWrite?.()
}

async function releaseIndex(tree: PublicationTarget, index: string, record: RecordOnDisk, land: boolean) {
  if ((await lockState(index, record)) !== "ours") return false
  const file = join(dirname(index), record.file ?? record.prepared)
  if (land && existsSync(file)) {
    await rename(file, index)
    tree.afterPublicationWrite?.()
    await syncDirectory(dirname(index))
    if ((await lockState(index, record)) !== "ours") return false
  }
  await unlink(index + ".lock")
  tree.afterPublicationWrite?.()
  await syncDirectory(dirname(index))
  return true
}

export async function complete(
  tree: PublicationTarget,
  index: string,
  record: RecordOnDisk,
  install: () => Promise<Kept>,
) {
  const { exec, parent } = tree
  const { dir } = parent
  const head = async () => (await gitOrThrow(exec, dir, ["rev-parse", "HEAD"])).stdout.trim()
  let current = await head()
  if (current === record.commit && !record.child && existsSync(join(dirname(index), record.prepared))) {
    const kept = await install()
    if (kept.size) {
      record = await keepFiles(tree, index, record, kept)
      await saveRecord(tree, publicationMarker(tree), record)
    }
  }
  const { child, commit } = record
  if (child && current === commit && (await lockState(index, record)) === "ours") {
    await withStrandedGitLockRecovery(dir, () =>
      compareAndSwapHead(exec, dir, 30000, "omo-kept", child, commit, NO_AUTO_MAINTENANCE),
    )
    tree.afterPublicationWrite?.()
  }
  current = await head()
  const landed = current === (record.child ?? record.commit)
  if (await releaseIndex(tree, index, record, landed)) await closePublication(tree, index, record)
  return landed ? current : undefined
}

// The caller holds the memory writer lock. Git's index lock protects the interval
// in which a plain commit would otherwise record the inverse of the publication.
export async function publishWithIndexLock(
  tree: PublicationTarget,
  plan: Publication,
  retry: IndexLockRetry,
  check: () => Promise<"dirty" | "foreign" | "retry" | undefined>,
  install: () => Promise<Kept>,
  publicationVeto?: PublicationVeto,
) {
  const { exec, parent } = tree
  const { dir } = parent
  const { head, commit } = plan
  const index = await indexPath(tree)
  if (!existsSync(publicationMarker(tree))) await removeAbandonedFiles(dirname(index), "index")
  const original = await readFile(index)
  const prepared = "omo-index-" + randomUUID()
  const file = join(dirname(index), prepared)
  const input = file + ".input"
  try {
    await link(index, input)
  } catch (error) {
    if (["EPERM", "ENOSYS", "EOPNOTSUPP", "ENOTSUP", "EXDEV"].includes(errorCode(error) ?? "")) return "unsupported"
    throw error
  }
  tree.afterPublicationWrite?.()
  const build = await exec.run(["read-tree", "-i", "-m", "--index-output=" + file, head, commit], {
    cwd: dir,
    indexFile: input,
    timeoutMs: 30000,
  })
  tree.afterPublicationWrite?.()
  if (build.code === 0) await sync(file, input)
  tree.afterPublicationWrite?.()
  await unlink(input)
  tree.afterPublicationWrite?.()
  const run = (args: string[]) => exec.run(args, { cwd: dir, indexFile: file, timeoutMs: 30_000 })
  if (build.code !== 0 || (await run(["diff", "--cached", "--quiet", commit, "--"])).code !== 0) {
    await rm(file, { force: true })
    return "dirty"
  }
  const data = await readFile(file)
  const record = { ...plan, prepared, size: data.length, hash: hashBytes(data) }
  await saveRecord(tree, publicationMarker(tree), record)
  const acquired = await acquire(index, file, retry)
  if (acquired !== true) {
    await closePublication(tree, index, record)
    return acquired === "unsupported" ? "unsupported" : "dirty"
  }
  tree.afterPublicationWrite?.()
  if ((await lockState(index, record)) !== "ours") throw new Error("Cannot verify publication lock")
  // A foreign git merge can fail on index.lock and still leave MERGE_HEAD for the next commit.
  const veto = (await check()) ?? (!(await readFile(index)).equals(original) ? "dirty" : publicationVeto?.())
  if (veto || !(await compareAndSwapHead(exec, dir, 30_000, "omo-reflection", commit, head, NO_AUTO_MAINTENANCE))) {
    await releaseIndex(tree, index, record, false)
    await closePublication(tree, index, record)
    return veto ?? "retry"
  }
  tree.afterPublicationWrite?.()
  const landed = await complete(tree, index, record, install)
  return landed ? { landed } : "dirty"
}
