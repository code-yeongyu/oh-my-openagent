// The commit path of a memory write: settle a pending rollback and interrupted worktree swaps, refuse
// unrelated or secret-like changes, stage exactly the written paths, and commit them.

import { commitJudgedByOutcome } from "./commit-outcome"
import { NoEffectiveChangesError } from "./errors"
import { NO_AUTO_MAINTENANCE } from "./no-auto-maintenance"
import { settlePendingRollback, type PendingRollbackRepo } from "./pending-rollback"
import { authorFlags, normalizePathspecs } from "./repo-arguments"
import type { GitCommand } from "./repo-git-command"
import { withStrandedGitLockRecovery } from "./repo-lock-sweep"
import { assertNoSecretLikeStaging } from "./repo-secret-staging"
import { assertNoUnrelatedChanges } from "./repo-status"
import type { GitCommitAuthor, GitCommitResult } from "./repo-types"

export interface CommitWritesRepo extends PendingRollbackRepo {
  statusAfterSwapRecovery(): Promise<string>
}

export interface GitCommitWritesOptions {
  readonly git: GitCommand
  readonly repo: CommitWritesRepo
  readonly installHooks: () => void | Promise<void>
  readonly commitTimeoutMs: number
}

export class GitCommitWrites {
  private readonly git: GitCommand
  private readonly repo: CommitWritesRepo
  private readonly installHooks: () => void | Promise<void>
  private readonly commitTimeoutMs: number

  constructor(options: GitCommitWritesOptions) {
    this.git = options.git
    this.repo = options.repo
    this.installHooks = options.installHooks
    this.commitTimeoutMs = options.commitTimeoutMs
  }

  async stageWrite(paths: readonly string[]): Promise<string[]> {
    await this.installHooks()
    const normalized = normalizePathspecs(paths)
    if (normalized.length === 0) throw new NoEffectiveChangesError(normalized)

    await settlePendingRollback(this.repo)
    await assertNoUnrelatedChanges(this.repo.dir, normalized, () => this.repo.statusAfterSwapRecovery())
    await this.stage(normalized)
    return normalized
  }

  async commitPrepared(paths: readonly string[], reason: string, author: GitCommitAuthor): Promise<GitCommitResult> {
    await this.installHooks()
    const normalized = normalizePathspecs(paths)
    if (normalized.length === 0) throw new NoEffectiveChangesError(normalized)
    await settlePendingRollback(this.repo)
    await assertNoUnrelatedChanges(this.repo.dir, normalized, () => this.repo.statusAfterSwapRecovery())
    if (!(await this.hasPathChanges(normalized))) throw new NoEffectiveChangesError(normalized)
    await assertNoSecretLikeStaging(normalized, (argv) => this.git.result(argv))
    return this.commitStaged(reason, author)
  }

  async stage(paths: readonly string[]): Promise<void> {
    await withStrandedGitLockRecovery(this.repo.dir, () => this.git.run(["add", "-A", "--", ...paths]))
  }

  async hasPathChanges(paths: readonly string[]): Promise<boolean> {
    return (await this.repo.status(paths)).trim().length > 0
  }

  async commitStaged(reason: string, author: GitCommitAuthor): Promise<GitCommitResult> {
    // Every index/ref mutation on the commit path runs through transient-lock retry plus stranded
    // lock recovery, so a SIGKILLed writer's debris never wedges or corrupts the repo (omo #10177).
    const landedAfterTimeout = await commitJudgedByOutcome(
      () =>
        withStrandedGitLockRecovery(this.repo.dir, () =>
          this.git.run([...NO_AUTO_MAINTENANCE, ...authorFlags(author), "commit", "-m", reason], this.commitTimeoutMs),
        ),
      { head: () => this.repo.head(), result: (argv) => this.git.result(argv) },
      reason,
    )
    return { committed: true, sha: landedAfterTimeout ?? (await this.requireHead()) }
  }

  async requireHead(): Promise<string> {
    const head = await this.repo.head()
    if (!head) throw new Error("Memory repository has no HEAD commit")
    return head
  }
}
