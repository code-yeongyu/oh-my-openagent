import { lstat, mkdir, rm, rmdir } from "node:fs/promises"
import path from "node:path"

export interface MemberWorktree {
  readonly worktreePath?: string
  /** The topmost directory made for `worktreePath`; absent when the path already existed. */
  readonly worktreeCreated?: string
}

/**
 * Makes a member's directory and says what had to be made. The topmost one is worked out here and not taken from
 * `mkdir`: on Windows its answer can spell the same directory differently, and removal compares the two paths.
 */
export async function makeMemberWorktree(absolutePath: string): Promise<MemberWorktree & { worktreePath: string }> {
  const worktreePath = path.resolve(absolutePath)
  let missing: string | undefined
  for (let current = worktreePath; !(await exists(current)); current = path.dirname(current)) {
    missing = current
    if (current === path.dirname(current)) break
  }
  const made = await mkdir(worktreePath, { recursive: true })
  return made === undefined || missing === undefined ? { worktreePath } : { worktreePath, worktreeCreated: missing }
}

async function exists(directory: string): Promise<boolean> {
  try {
    await lstat(directory)
    return true
  } catch (error) {
    if (codeOf(error) === "ENOENT") return false
    throw error
  }
}

/**
 * The directories team creation made for this member, from its own up to `worktreeCreated`. Empty when it made none, and
 * when the record cannot be trusted: a path that is not absolute, or two paths that do not belong together.
 */
function createdDirectories({ worktreePath, worktreeCreated }: MemberWorktree): string[] {
  if (worktreePath === undefined || worktreeCreated === undefined) return []
  if (!path.isAbsolute(worktreePath) || !path.isAbsolute(worktreeCreated)) return []
  const top = path.resolve(worktreeCreated)
  const directories: string[] = []
  for (let current = path.resolve(worktreePath); ; current = path.dirname(current)) {
    directories.push(current)
    if (current === top) return directories
    if (current === path.dirname(current)) return []
  }
}

/** Whether every one of them is still a directory of its own. Through a link the removal would reach somebody else's files. */
async function areRealDirectories(directories: readonly string[]): Promise<boolean> {
  for (const directory of directories) {
    try {
      if (!(await lstat(directory)).isDirectory()) return false
    } catch (error) {
      if (codeOf(error) !== "ENOENT") throw error
    }
  }
  return true
}

/**
 * Removes the directories team creation made for these members, and nothing else: a `worktreePath` that already
 * existed belongs to the user (#11072), and a created parent can hold another team's work by now, so parents go only
 * while they are empty (#18263). Whatever is in doubt stays. Returns the members' own directories that were removed.
 */
export async function removeMemberWorktrees(members: readonly MemberWorktree[]): Promise<string[]> {
  const own = new Set<string>()
  const parents = new Set<string>()
  for (const member of members) {
    const [directory, ...above] = createdDirectories(member)
    if (directory === undefined || !(await areRealDirectories([directory, ...above]))) continue
    await rm(directory, { recursive: true, force: true })
    own.add(directory)
    for (const parent of above) parents.add(parent)
  }
  for (const parent of [...parents].sort((a, b) => b.length - a.length)) await removeIfEmpty(parent)
  return [...own]
}

async function removeIfEmpty(directory: string): Promise<void> {
  try {
    await rmdir(directory)
  } catch (error) {
    // Windows and some file systems report a directory that is not empty as EEXIST, EPERM or EACCES.
    if (!["ENOENT", "ENOTEMPTY", "ENOTDIR", "EEXIST", "EPERM", "EACCES"].includes(codeOf(error))) throw error
  }
}

const codeOf = (error: unknown): string => (error instanceof Error && "code" in error ? String(error.code) : "")
