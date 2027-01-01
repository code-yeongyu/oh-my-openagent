import { lstat, rm, rmdir } from "node:fs/promises"
import path from "node:path"

export interface MemberWorktree {
  readonly worktreePath?: string
  /** The topmost directory `mkdir` made for `worktreePath`; absent when the path already existed. */
  readonly worktreeCreated?: string
}

/** `path.resolve` removes "..", but the system follows a link first, so such a path can name another directory. */
const isPlainAbsolute = (value: string): boolean => path.isAbsolute(value) && !value.split(/[\\/]/).includes("..")

/** Windows can spell the directory `mkdir` made differently from the path it was asked for. Letter case has to match. */
const spelling = (value: string): string => path.toNamespacedPath(path.resolve(value))

/** The member's own directory and the parents made with it, or nothing when the record does not hold together. */
function madeDirectories(own: string, top: string): string[] {
  const directories: string[] = []
  for (let current = path.resolve(own); ; current = path.dirname(current)) {
    directories.push(current)
    if (spelling(current) === spelling(top)) return directories
    if (current === path.dirname(current)) return []
  }
}

/** Whether each is still a directory or gone. A file or a link in the place of one is somebody else's. */
async function areDirectories(directories: readonly string[]): Promise<boolean> {
  for (const directory of directories) {
    const stats = await lstat(directory).catch((error: unknown) => {
      if (codeOf(error) === "ENOENT") return undefined
      if (codeOf(error) === "ENOTDIR") return "below a file"
      throw error
    })
    if (stats === "below a file" || stats?.isDirectory() === false) return false
  }
  return true
}

/**
 * Removes what team creation made for these members. A directory goes with its contents only when it is exactly the one
 * that was made. When parents were made with it, somebody else can work in them by now (#18263), so then only empty
 * directories go and the rest stays for the user. Without a record nobody knows who made the path, so it stays (#11072).
 * `kept` names the members' directories that were made but are still there, so that nobody takes them for removed.
 * A failure goes to `errors`. With `stopOnError` nothing more is removed after it; otherwise the others go on.
 */
export async function removeMemberWorktrees(
  members: readonly MemberWorktree[],
  { stopOnError = false }: { readonly stopOnError?: boolean } = {},
): Promise<{ removed: string[]; kept: string[]; errors: Error[] }> {
  const removed: string[] = []
  const kept: string[] = []
  const errors: Error[] = []
  const parents = new Set<string>()
  for (const { worktreePath, worktreeCreated } of members) {
    if (!worktreePath || !worktreeCreated) continue
    try {
      const isPlain = isPlainAbsolute(worktreePath) && isPlainAbsolute(worktreeCreated)
      // A record from before is trusted only when both paths are the same text; `rm` then runs on it as it always did.
      if (worktreePath === worktreeCreated || (isPlain && spelling(worktreePath) === spelling(worktreeCreated))) {
        if (!path.isAbsolute(worktreeCreated) || !(await areDirectories([worktreeCreated]))) {
          kept.push(worktreePath)
          continue
        }
        await rm(worktreeCreated, { recursive: true, force: true })
        removed.push(worktreePath)
        continue
      }
      const [own, ...above] = isPlain ? madeDirectories(worktreePath, worktreeCreated) : []
      if (own === undefined || !(await areDirectories([own, ...above])) || !(await removeEmpty(own))) {
        kept.push(worktreePath)
        continue
      }
      removed.push(worktreePath)
      for (const parent of above) parents.add(parent)
    } catch (error) {
      errors.push(asError(error))
      if (stopOnError) return { removed, kept, errors }
    }
  }
  for (const parent of [...parents].sort((a, b) => b.length - a.length)) {
    await removeEmpty(parent).catch((error: unknown) => errors.push(asError(error)))
  }
  return { removed, kept, errors }
}

/** `rmdir` refuses a directory that is not empty, and a link. */
export async function removeEmpty(directory: string): Promise<boolean> {
  try {
    await rmdir(directory)
    return true
  } catch (error) {
    const code = codeOf(error)
    if (code === "ENOENT") return true
    if (["ENOTEMPTY", "ENOTDIR", "EEXIST", "EPERM", "EACCES", "EBUSY", "EINVAL", "ELOOP"].includes(code)) return false
    throw error
  }
}

const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)))

const codeOf = (error: unknown): string => (error instanceof Error && "code" in error ? String(error.code) : "")
