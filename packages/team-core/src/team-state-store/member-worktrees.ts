import { rm, rmdir } from "node:fs/promises"
import path from "node:path"

export interface MemberWorktree {
  readonly worktreePath?: string
  /** The topmost directory `mkdir` made for `worktreePath`; absent when the path already existed. */
  readonly worktreeCreated?: string
}

const isInside = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

/** The created parents of the member's own directory, the innermost first. */
function createdParents({ worktreePath, worktreeCreated }: Required<MemberWorktree>): string[] {
  const parents: string[] = []
  let current = path.dirname(worktreePath)
  while (current === worktreeCreated || isInside(worktreeCreated, current)) {
    parents.push(current)
    current = path.dirname(current)
  }
  return parents
}

/**
 * Removes the directories team creation made for these members, and nothing else: a `worktreePath` that already
 * existed belongs to the user (#11072), and a created parent can hold another team's work by now, so parents go only
 * while they are empty (#18263). Returns the members' own directories that were removed.
 */
export async function removeMemberWorktrees(members: readonly MemberWorktree[]): Promise<string[]> {
  const created = members.filter(
    (member): member is Required<MemberWorktree> =>
      member.worktreePath !== undefined &&
      member.worktreeCreated !== undefined &&
      (member.worktreePath === member.worktreeCreated || isInside(member.worktreeCreated, member.worktreePath)),
  )
  const own = [...new Set(created.map((member) => member.worktreePath))]
  for (const directory of own) await rm(directory, { recursive: true, force: true })

  const parents = [...new Set(created.flatMap(createdParents))].sort((a, b) => b.length - a.length)
  for (const parent of parents) await removeIfEmpty(parent)
  return own
}

async function removeIfEmpty(directory: string): Promise<void> {
  try {
    await rmdir(directory)
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined
    // Windows and some file systems report a directory that is not empty as EEXIST, EPERM or EACCES.
    if (!["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(String(code))) throw error
  }
}
