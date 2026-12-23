import { join } from "node:path"
import { runBaselineRead } from "./baseline-read"
import { exists } from "./command"

/** What a child can leave in a submodule that neither its checkout nor its branches show. */
export interface SubmoduleTraces {
  /** Unix time in seconds. */
  readonly takenAt: number
  /** Worktrees per submodule path. */
  readonly worktrees: Readonly<Record<string, readonly string[]>>
}

export async function captureSubmoduleTraces(root: string, paths: readonly string[]): Promise<SubmoduleTraces> {
  const takenAt = Math.floor(Date.now() / 1000)
  const worktrees: Record<string, readonly string[]> = {}
  for (const path of paths) worktrees[path] = await listWorktrees(join(root, path))
  return { takenAt, worktrees }
}

/**
 * True when a tag or a remote-tracking ref holds a commit made since `before`, or a worktree was added. Those refs also
 * change with a plain fetch, so only the commit time tells a child's commit from a published one. A commit someone else
 * published in the meantime counts too: that keeps a copy too many, never one too few.
 */
export async function leftTraces(
  root: string,
  path: string,
  carried: readonly string[],
  before: SubmoduleTraces,
): Promise<boolean> {
  const dir = join(root, path)
  const args = ["rev-list", "--max-count=1", `--since-as-filter=${before.takenAt}`, "--tags", "--remotes", "--not"]
  const made = await runBaselineRead([...args, ...carried], { cwd: dir })
  if (made.stdout.length > 0) return true
  const known = new Set(before.worktrees[path])
  return (await listWorktrees(dir)).some((worktree) => !known.has(worktree))
}

/** The worktrees besides the submodule's own checkout that still exist. */
async function listWorktrees(dir: string): Promise<string[]> {
  const listed = (await runBaselineRead(["worktree", "list", "--porcelain", "-z"], { cwd: dir })).stdout.toString()
  const paths = listed.split("\0").flatMap((line) => (line.startsWith("worktree ") ? [line.slice(9)] : []))
  const present: string[] = []
  for (const path of paths.slice(1)) if (await exists(join(path, ".git"))) present.push(path)
  return present
}
