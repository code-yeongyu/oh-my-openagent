import { rm, rmdir } from "node:fs/promises"
import path from "node:path"

export interface MemberWorktree {
  readonly worktreePath?: string
  /** The topmost directory `mkdir` made for `worktreePath`; absent when the path already existed. */
  readonly worktreeCreated?: string
}

/** Windows can spell the directory `mkdir` made differently from the path it was asked for. */
const isSame = (a: string, b: string): boolean =>
  path.relative(path.toNamespacedPath(a), path.toNamespacedPath(b)) === ""

/** The member's own directory and the parents made with it. Empty when the record does not hold together. */
function madeDirectories(own: string, top: string): string[] {
  const hasDots = [own, top].some((value) => value.split(/[\\/]/).includes(".."))
  if (hasDots || !path.isAbsolute(own) || !path.isAbsolute(top)) return []
  const directories = [own]
  for (let current = own; !isSame(current, top); directories.push(current)) {
    const parent = path.dirname(current)
    if (parent === current) return []
    current = parent
  }
  return directories
}

/**
 * Removes what team creation made for these members. A directory goes with its contents only when it is exactly the one
 * that was made. When parents were made with it, somebody else can work in them by now (#18263), so then only empty
 * directories go and the rest stays for the user. A path that already existed is never removed (#11072).
 * `kept` names the members' directories that were made but are still there, so that nobody takes them for removed.
 */
export async function removeMemberWorktrees(
  members: readonly MemberWorktree[],
): Promise<{ removed: string[]; kept: string[] }> {
  const removed: string[] = []
  const kept: string[] = []
  const parents = new Set<string>()
  for (const { worktreePath, worktreeCreated } of members) {
    if (!worktreePath || !worktreeCreated) continue
    if (path.isAbsolute(worktreeCreated) && isSame(worktreePath, worktreeCreated)) {
      await rm(worktreeCreated, { recursive: true, force: true })
      removed.push(worktreePath)
      continue
    }
    const [own, ...above] = madeDirectories(worktreePath, worktreeCreated)
    if (own === undefined) {
      kept.push(worktreePath)
      continue
    }
    if (await removeEmpty(own)) removed.push(own)
    else kept.push(own)
    for (const parent of above) parents.add(parent)
  }
  for (const parent of [...parents].sort((a, b) => b.length - a.length)) await removeEmpty(parent)
  return { removed, kept }
}

/** `rmdir` refuses a directory that is not empty, and a link. */
async function removeEmpty(directory: string): Promise<boolean> {
  try {
    await rmdir(directory)
    return true
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : ""
    if (code === "ENOENT") return true
    if (["ENOTEMPTY", "ENOTDIR", "EEXIST", "EPERM", "EACCES", "EBUSY"].includes(code)) return false
    throw error
  }
}
