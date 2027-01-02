import { withSerializedGitConfigMutation } from "./config-lock"
import { DirtyRepoError } from "./errors"
import { createNodeGitExec } from "./exec"
import { describeDirtyMarkdownEncodingIssues } from "./porcelain"
import { GitPathStateStore } from "./path-state"
import { commandError, normalizePathspecs } from "./repo-arguments"
import { GitCommitWrites } from "./repo-commit-writes"
import { runMemoryRepoMaintenance } from "./repo-maintenance"
import { ensureRepoConfigDefaults } from "./repo-config-defaults"
import { PathCommitTimes } from "./repo-commit-times"
import { GitCommand } from "./repo-git-command"
import { initializeMemoryRepo } from "./repo-init"
import { restorePathsToHead, unstagePaths } from "./repo-path-restore"
import { GitRevisionReads } from "./repo-revision-reads"
import { addWorktree, mergeRef, removeWorktree } from "./repo-worktrees"
import { settlePendingRollback } from "./pending-rollback"
import { StrandedWorktreeSwapError, recoverStrandedWorktreeSwaps } from "./worktree-swap-debris"
import { migrateRegisteredMemoryHooks } from "./hook-migration"
import type {
  GitCommitAuthor,
  GitCommitResult,
  GitLogOptions,
  GitMaintenanceOptions,
  GitMaintenanceResult,
  GitMemoryRepoOptions,
  GitMergeOptions,
  GitTreeBlobEntry,
  GitTreeSizedEntry,
  InitializeGitRepoOptions,
  MemoryCommit,
} from "./repo-types"

export type {
  GitCommitAuthor,
  GitCommitResult,
  GitLogOptions,
  GitMaintenanceOptions,
  GitMaintenanceResult,
  GitMemoryRepoOptions,
  GitMergeOptions,
  GitSeedFile,
  GitTreeBlobEntry,
  GitTreeSizedEntry,
  InitializeGitRepoOptions,
  MemoryCommit,
} from "./repo-types"

// `git commit` runs the memory hooks (secret screening, frontmatter checks, the mirror push) on
// top of the write itself, and on a loaded host that took longer than GIT_TIMEOUT_MS: the commit
// was killed after updating HEAD and stranded HEAD.lock (omo #10199 field incident). A commit
// therefore gets a larger budget, and a timed-out commit is still judged by what landed.
const COMMIT_TIMEOUT_MS = 120_000
// git commit/merge end with `git maintenance run --auto --detach`, which can start a background
// gc (cruft pack + prune of loose objects) that races the next writer and readers outside every
// memory lock (omo #10177). Packing belongs to `maintain()` under the maintenance lock only.
export { NO_AUTO_MAINTENANCE } from "./no-auto-maintenance"

export class GitMemoryRepo {
  readonly dir: string
  readonly agentId: string
  readonly pathState: GitPathStateStore
  readonly git: GitCommand
  private readonly hookInstaller: (dir: string) => void | Promise<void>
  private readonly reads: GitRevisionReads
  private readonly commitTimes: PathCommitTimes
  private readonly writes: GitCommitWrites

  constructor(options: GitMemoryRepoOptions) {
    this.dir = options.dir
    this.agentId = options.agentId
    const exec = options.exec ?? createNodeGitExec()
    this.git = new GitCommand(this.dir, exec)
    this.pathState = new GitPathStateStore(this.dir, exec)
    // Every writer migrates the omo hooks an older release left behind before it commits (#12221).
    this.hookInstaller =
      options.installHooks ??
      ((dir) => {
        migrateRegisteredMemoryHooks(dir)
      })
    this.reads = new GitRevisionReads(this.git)
    this.commitTimes = new PathCommitTimes(this.dir, this.git, (revision) => this.reads.lsTree(revision))
    this.writes = new GitCommitWrites({
      git: this.git,
      repo: this,
      installHooks: () => this.hookInstaller(this.dir),
      commitTimeoutMs: options.commitTimeoutMs ?? COMMIT_TIMEOUT_MS,
    })
  }

  init(options: InitializeGitRepoOptions = {}): Promise<string> {
    return initializeMemoryRepo(
      {
        dir: this.dir,
        agentId: this.agentId,
        git: this.git,
        writes: this.writes,
        installHooks: this.hookInstaller,
        ensureIdentity: (authorName) => this.ensureIdentity(authorName),
        head: () => this.head(),
      },
      options,
    )
  }

  async prepareWrite(): Promise<void> {
    await this.hookInstaller(this.dir)
    await settlePendingRollback(this)
  }

  async cleanCheck(): Promise<void> {
    await this.prepareWrite()
    const porcelain = await this.statusAfterSwapRecovery()
    if (!porcelain.trim()) return
    throw new DirtyRepoError(porcelain, describeDirtyMarkdownEncodingIssues(this.dir, porcelain))
  }

  async commitWrite(paths: readonly string[], reason: string, author: GitCommitAuthor): Promise<GitCommitResult> {
    const normalized = await this.writes.stageWrite(paths)
    return this.commitPrepared(normalized, reason, author)
  }

  commitPrepared(paths: readonly string[], reason: string, author: GitCommitAuthor): Promise<GitCommitResult> {
    return this.writes.commitPrepared(paths, reason, author)
  }

  async status(paths: readonly string[] = []): Promise<string> {
    const normalized = normalizePathspecs(paths)
    const suffix = normalized.length > 0 ? ["--", ...normalized] : []
    return (
      await this.git.run(["-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=all", ...suffix])
    ).stdout
  }

  /** `status()` after settling what an interrupted worktree swap left behind; throws StrandedWorktreeSwapError for kept debris. */
  async statusAfterSwapRecovery(): Promise<string> {
    const porcelain = await this.status()
    const recovery = await recoverStrandedWorktreeSwaps({ dir: this.dir, git: this.git, porcelain })
    if (recovery.kept.length > 0) throw new StrandedWorktreeSwapError(recovery.kept)
    return recovery.restored.length + recovery.removed.length > 0 ? this.status() : porcelain
  }

  head(): Promise<string | null> {
    return this.reads.head()
  }
  headCommitTimestamp(): Promise<number | null> {
    return this.reads.headCommitTimestamp()
  }
  lsTree(revision = "HEAD", path?: string): Promise<string[]> {
    return this.reads.lsTree(revision, path)
  }
  lsTreeSized(revision = "HEAD"): Promise<readonly GitTreeSizedEntry[]> {
    return this.reads.lsTreeSized(revision)
  }
  lsTreeBlobs(revision = "HEAD"): Promise<readonly GitTreeBlobEntry[]> {
    return this.reads.lsTreeBlobs(revision)
  }
  show(revision: string, path: string): Promise<string> {
    return this.reads.show(revision, path)
  }
  pathCommitTimes(revision: string): Promise<ReadonlyMap<string, number>> {
    return this.commitTimes.at(revision)
  }
  readBlobs(oids: readonly string[]): Promise<ReadonlyMap<string, string>> {
    return this.reads.readBlobs(oids)
  }
  log(options: GitLogOptions = {}): Promise<readonly MemoryCommit[]> {
    return this.reads.log(options)
  }

  /**
   * Roll index and worktree back to HEAD for the given pathspecs after a refused
   * staging: paths tracked at HEAD are restored on both sides (`git restore
   * --source=HEAD --staged --worktree`), and paths new at HEAD are unstaged and
   * removed, so a refused tool call leaves no trace behind.
   */
  async restorePaths(paths: readonly string[]): Promise<void> {
    const normalized = normalizePathspecs(paths)
    if (normalized.length === 0) return
    const atHead = new Set(await this.lsTree("HEAD"))
    await restorePathsToHead(
      this.git,
      normalized.filter((path) => atHead.has(path)),
      normalized.filter((path) => !atHead.has(path)),
    )
  }

  /** Undo staged entries only; the working tree is left exactly as it is. */
  unstage(tracked: readonly string[], untracked: readonly string[]): Promise<void> {
    return unstagePaths(this.git, tracked, untracked)
  }

  /** Packs loose objects off the hot path; see `runMemoryRepoMaintenance`. */
  maintain(options: GitMaintenanceOptions): Promise<GitMaintenanceResult> {
    return runMemoryRepoMaintenance(
      (argv, timeoutMs, signal) => this.git.run(argv, timeoutMs, signal, { processGroup: true }),
      options,
    )
  }

  worktreeAdd(path: string, branch: string, startPoint = "HEAD"): Promise<void> {
    return addWorktree(this.git, path, branch, startPoint)
  }

  worktreeRemove(path: string, force = true): Promise<void> {
    return removeWorktree(this.git, path, force)
  }

  async merge(ref: string, options: GitMergeOptions = {}): Promise<string> {
    await mergeRef(this.git, ref, options)
    return this.writes.requireHead()
  }

  async configGet(key: string): Promise<string | null> {
    const result = await this.git.result(["config", "--local", "--get", key])
    if (result.code === 1) return null
    if (result.code !== 0) throw commandError(["config", "--local", "--get", key], result)
    return result.stdout.trim() || null
  }

  async configSet(key: string, value: string): Promise<void> {
    await withSerializedGitConfigMutation(this.dir, async () => {
      await this.git.run(["config", "--local", key, value])
    })
  }

  private ensureIdentity(authorName: string): Promise<void> {
    return ensureRepoConfigDefaults(this, this.git, authorName)
  }
}
