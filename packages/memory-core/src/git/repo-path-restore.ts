// Undoing a refused staging: roll index and worktree back to HEAD, or unstage while keeping files.

import { join } from "node:path"
import { memoryFiles } from "../memfs/memory-files"
import type { GitCommand } from "./repo-git-command"
import { withStrandedGitLockRecovery } from "./repo-lock-sweep"
import { ignoreMissing } from "./worktree-restore"

export async function restorePathsToHead(
  git: GitCommand,
  tracked: readonly string[],
  untracked: readonly string[],
): Promise<void> {
  if (tracked.length > 0) {
    await withStrandedGitLockRecovery(git.dir, () =>
      git.run(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked]),
    )
  }
  for (const path of untracked) {
    await withStrandedGitLockRecovery(git.dir, () => git.run(["rm", "-q", "--cached", "--ignore-unmatch", "--", path]))
    await memoryFiles(git.dir).remove(join(git.dir, path)).catch(ignoreMissing)
  }
}

export async function unstagePaths(
  git: GitCommand,
  tracked: readonly string[],
  untracked: readonly string[],
): Promise<void> {
  if (tracked.length > 0) {
    await withStrandedGitLockRecovery(git.dir, () =>
      git.run(["restore", "--source=HEAD", "--staged", "--", ...tracked]),
    )
  }
  if (untracked.length > 0) {
    await withStrandedGitLockRecovery(git.dir, () =>
      git.run(["rm", "-q", "--cached", "-f", "--ignore-unmatch", "--", ...untracked]),
    )
  }
}
