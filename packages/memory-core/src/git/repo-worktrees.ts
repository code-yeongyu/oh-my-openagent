// Linked worktrees and the merge that brings a worktree branch back into the memory repository.

import { withGitLockRetry } from "./config-lock"
import { NO_AUTO_MAINTENANCE } from "./no-auto-maintenance"
import type { GitCommand } from "./repo-git-command"
import { withStrandedGitLockRecovery } from "./repo-lock-sweep"
import type { GitMergeOptions } from "./repo-types"
import { withSerializedGitWorktreeMutation } from "./worktree-mutation-queue"

export async function addWorktree(git: GitCommand, path: string, branch: string, startPoint: string): Promise<void> {
  await withSerializedGitWorktreeMutation(git.dir, () =>
    withGitLockRetry(() => git.run(["worktree", "add", "-b", branch, path, startPoint])),
  )
}

export async function removeWorktree(git: GitCommand, path: string, force: boolean): Promise<void> {
  await withSerializedGitWorktreeMutation(git.dir, () =>
    withGitLockRetry(() => git.run(["worktree", "remove", ...(force ? ["--force"] : []), path])),
  )
}

export async function mergeRef(git: GitCommand, ref: string, options: GitMergeOptions): Promise<void> {
  const argv: string[] = [...NO_AUTO_MAINTENANCE, "merge"]
  if (options.noFF ?? true) argv.push("--no-ff")
  if (options.message) argv.push("-m", options.message)
  argv.push(ref)
  await withStrandedGitLockRecovery(git.dir, () => git.run(argv))
}
