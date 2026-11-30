// First open of a memory repository: create it on branch main, install hooks, pin the local config,
// and land the initial commit with the seed files (or an empty one when there are none).

import { dirname, join } from "node:path"
import { existsSync, mkdir, writeFile } from "../fs/resilient"
import { withGitLockRetry } from "./config-lock"
import { NO_AUTO_MAINTENANCE } from "./no-auto-maintenance"
import { authorFlags, normalizeSeedPath } from "./repo-arguments"
import type { GitCommitWrites } from "./repo-commit-writes"
import type { GitCommand } from "./repo-git-command"
import { withStrandedGitLockRecovery } from "./repo-lock-sweep"
import type { GitCommitAuthor, InitializeGitRepoOptions } from "./repo-types"

const INITIAL_COMMIT = "chore: initialize local memory"
const EMPTY_INITIAL_COMMIT = "chore: initialize empty local memory"

export interface MemoryRepoInitTarget {
  readonly dir: string
  readonly agentId: string
  readonly git: GitCommand
  readonly writes: GitCommitWrites
  readonly installHooks: (dir: string) => void | Promise<void>
  ensureIdentity(authorName: string): Promise<void>
  head(): Promise<string | null>
}

export async function initializeMemoryRepo(
  target: MemoryRepoInitTarget,
  options: InitializeGitRepoOptions,
): Promise<string> {
  const { dir, git, writes } = target
  await mkdir(dir, { recursive: true })
  if (!existsSync(join(dir, ".git"))) {
    await withGitLockRetry(() => git.run(["init", "--template="]))
    await withGitLockRetry(() => git.run(["symbolic-ref", "HEAD", "refs/heads/main"]))
  }

  await (options.installHooks ?? target.installHooks)(dir)
  await target.ensureIdentity(options.authorName?.trim() || "OmO Agent")
  const currentHead = await target.head()
  if (currentHead) return currentHead

  const paths: string[] = []
  for (const seed of options.seedFiles ?? []) {
    const relativePath = normalizeSeedPath(seed.relativePath)
    const fullPath = join(dir, relativePath)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, seed.content, "utf8")
    paths.push(relativePath)
  }

  const author: GitCommitAuthor = {
    agentId: target.agentId,
    authorName: options.authorName?.trim() || "OmO Agent",
  }
  if (paths.length > 0) {
    await writes.stage(paths)
    if (await writes.hasPathChanges(paths)) {
      return (await writes.commitStaged(INITIAL_COMMIT, author)).sha
    }
  }

  await withStrandedGitLockRecovery(dir, () =>
    git.run([...NO_AUTO_MAINTENANCE, ...authorFlags(author), "commit", "--allow-empty", "-m", EMPTY_INITIAL_COMMIT]),
  )
  return writes.requireHead()
}
