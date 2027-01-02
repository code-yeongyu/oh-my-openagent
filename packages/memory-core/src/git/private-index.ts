import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { mkdir, rm } from "../fs/resilient"
import { withGitLockRetry } from "./config-lock"
import type { GitExec } from "./exec"

export interface TreeOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly stdin?: string
  readonly indexFile?: string
}
export type TreeGit = (argv: readonly string[], options?: TreeOptions) => Promise<string>

/** Build a tree without reading or writing the repository's real index. */
export async function privateTree<T>(
  gitDir: string,
  run: TreeGit,
  parent: string | null,
  edit: (run: TreeGit, writeTree: () => Promise<string>) => Promise<T>,
): Promise<T> {
  const dir = join(gitDir, "omo-sync")
  const indexFile = join(dir, `index.${randomBytes(12).toString("hex")}`)
  await mkdir(dir, { recursive: true })
  const git: TreeGit = (argv, options) => run(argv, { ...options, indexFile })
  try {
    await git(parent === null ? ["read-tree", "--empty"] : ["read-tree", parent])
    return await edit(git, () => withGitLockRetry(() => git(["write-tree"])))
  } finally {
    await rm(indexFile, { force: true })
    await rm(indexFile + ".lock", { force: true })
  }
}

export function commitTree(
  run: TreeGit,
  tree: string,
  parents: readonly string[],
  message: string,
  env?: NodeJS.ProcessEnv,
) {
  return withGitLockRetry(() =>
    run(["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-F", "-"], { env, stdin: message }),
  )
}

/** A compare-and-swap miss requires recalculation. A lock or I/O error does not. */
export async function compareAndSwapHead(
  exec: GitExec,
  cwd: string,
  timeoutMs: number,
  reason: string,
  commit: string,
  parent: string | null,
  flags: readonly string[] = [],
): Promise<boolean> {
  const moved = await exec.run(
    [...flags, "update-ref", "-m", reason, "HEAD", commit, parent ?? "0".repeat(commit.length)],
    { cwd, timeoutMs },
  )
  if (moved.code === 0) return true
  const current = await exec.run(["rev-parse", "--verify", "-q", "HEAD"], { cwd, timeoutMs })
  if (current.code === 0 && current.stdout.trim() !== parent) return false
  throw new Error(`git update-ref failed (${moved.code}): ${moved.stderr.trim()}`)
}
