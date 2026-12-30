import { randomUUID } from "node:crypto"
import { lstat, mkdir, rename, rm, rmdir } from "node:fs/promises"
import path from "node:path"

export interface MemberWorktree {
  readonly worktreePath?: string
  /** The topmost directory made for `worktreePath`; absent when the path already existed. */
  readonly worktreeCreated?: string
}

/** The system follows a link before it applies "..", `path.resolve` does not: the two can name different directories. */
const isPlainAbsolute = (value: string): boolean => path.isAbsolute(value) && !value.split(/[\\/]/).includes("..")

/**
 * Makes a member's directory and says which directories that took. They are made one by one, so that a parent another
 * process makes in the meantime is never recorded as ours. A path with ".." is made as given and never removed.
 */
export async function makeMemberWorktree(absolutePath: string): Promise<MemberWorktree & { worktreePath: string }> {
  if (!isPlainAbsolute(absolutePath)) {
    await mkdir(absolutePath, { recursive: true })
    return { worktreePath: absolutePath }
  }
  const worktreePath = path.resolve(absolutePath)
  const missing: string[] = []
  for (let current = worktreePath; !(await exists(current)); current = path.dirname(current)) {
    missing.unshift(current)
    if (current === path.dirname(current)) break
  }
  let worktreeCreated: string | undefined
  for (const directory of missing) {
    try {
      await mkdir(directory)
      worktreeCreated ??= directory
    } catch (error) {
      if (codeOf(error) !== "EEXIST") throw error
      worktreeCreated = undefined
    }
  }
  // Refuses a path that is there but is not a directory.
  await mkdir(worktreePath, { recursive: true })
  return worktreeCreated === undefined ? { worktreePath } : { worktreePath, worktreeCreated }
}

/**
 * The directories team creation made for this member, from its own up to `worktreeCreated`. Empty when it made none, and
 * when the record cannot be trusted: a path that is not plain, or two paths that do not belong together.
 */
function createdDirectories({ worktreePath, worktreeCreated }: MemberWorktree): string[] {
  if (worktreePath === undefined || worktreeCreated === undefined) return []
  if (!isPlainAbsolute(worktreePath) || !isPlainAbsolute(worktreeCreated)) return []
  const top = path.resolve(worktreeCreated)
  const directories: string[] = []
  for (let current = path.resolve(worktreePath); ; current = path.dirname(current)) {
    directories.push(current)
    if (current === top) return directories
    if (current === path.dirname(current)) return []
  }
}

/**
 * Which directory the member's own path names, if every one of them up to the top is a real directory: through a link the
 * removal would reach somebody else's files. The own one is read first, so a parent replaced before that is noticed.
 */
async function identityOf(directories: readonly string[]): Promise<string | undefined> {
  let own: string | undefined
  for (const directory of directories) {
    const identity = await directoryIdentity(directory)
    if (identity === undefined) return undefined
    own ??= identity
  }
  return own
}

async function directoryIdentity(directory: string): Promise<string | undefined> {
  try {
    const stats = await lstat(directory, { bigint: true })
    return stats.isDirectory() ? `${stats.dev}:${stats.ino}` : undefined
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined
    throw error
  }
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
    const directories = createdDirectories(member)
    const [directory, ...above] = directories
    if (directory === undefined) continue
    const identity = await identityOf(directories)
    if (identity === undefined || !(await removeDirectory(directory, identity))) continue
    own.add(directory)
    for (const parent of above) parents.add(parent)
  }
  for (const parent of [...parents].sort((a, b) => b.length - a.length)) await removeIfEmpty(parent)
  return [...own]
}

/**
 * Moves the directory to a name nobody else has, makes sure it is the one that was checked, and removes it there. A parent
 * replaced by a link at any moment then leads to a name that does not exist behind the link.
 */
async function removeDirectory(directory: string, identity: string): Promise<boolean> {
  const moved = path.join(path.dirname(directory), `.omo-removing-${randomUUID()}`)
  await rename(directory, moved)
  if ((await directoryIdentity(moved)) !== identity) {
    await rename(moved, directory)
    return false
  }
  await rm(moved, { recursive: true, force: true })
  return true
}

async function removeIfEmpty(directory: string): Promise<void> {
  try {
    await rmdir(directory)
  } catch (error) {
    // Windows and some file systems report a directory that is not empty as EEXIST, EPERM or EACCES.
    if (!["ENOENT", "ENOTEMPTY", "ENOTDIR", "EEXIST", "EPERM", "EACCES"].includes(codeOf(error))) throw error
  }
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

const codeOf = (error: unknown): string => (error instanceof Error && "code" in error ? String(error.code) : "")
