// SyncRepo over the memory repo's git, through memory-core's own exec boundary. The sync commit
// is built with plumbing so it never depends on a clean tree: the tree is HEAD plus exactly the
// rendered paths, assembled in a private index; the commit is authored `OmO Sync`; HEAD moves by
// compare-and-swap (`update-ref <new> <old>`), so an agent commit landing meanwhile is kept and
// the sync is rebuilt on top of it. Only the committed paths' index entries are then synced, by
// `syncIndex` once the journal records the commit. A person's uncaptured edits elsewhere stay dirty
// and unstaged.

import { privateTree, commitTree, compareAndSwapHead, type TreeOptions } from "../../../git/private-index"
import { join } from "node:path"

import { existsSync } from "../../../fs/resilient"
import { gitPath } from "../../../git/git-dir"
import { createNodeGitExec, type GitExec } from "../../../git/exec"
import { withGitLockRetry } from "../../../git/config-lock"
import { withStrandedGitLockRecovery } from "../../../git/repo-lock-sweep"
import { STABLE_LOG_OUTPUT } from "../../../git/stable-log-output"
import type { SyncRepo } from "../ports"

const SYNC_AUTHOR = { name: "OmO Sync", email: "sync@omo.invalid" }
const TIMEOUT_MS = 60_000
const CAS_ATTEMPTS = 5
/** Reconciliation looks for its trailer among recent history only. */
const TRAILER_SCAN = 1_000
/** Sync paths are item keys, never patterns: `:/`, `*`, `?` and `[` must name files, not match them. */
const LITERAL = "--literal-pathspecs"

export class SyncCommitError extends Error {
  override readonly name = "SyncCommitError"
}

export interface GitSyncRepoOptions {
  readonly root: string
  readonly exec?: GitExec
}

export function createGitSyncRepo(options: GitSyncRepoOptions): SyncRepo {
  const { root } = options
  const exec = options.exec ?? createNodeGitExec()
  const gitDir = gitPath(root, ".")
  const run = async (argv: readonly string[], { env, stdin, indexFile }: TreeOptions = {}): Promise<string> => {
    const result = await exec.run(argv, {
      cwd: root,
      timeoutMs: TIMEOUT_MS,
      ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
      ...(stdin === undefined ? {} : { stdin }),
      ...(indexFile === undefined ? {} : { indexFile }),
    })
    if (result.code !== 0)
      throw new SyncCommitError(
        `git ${argv.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? argv[0]} failed (${result.code}): ${result.stderr.trim()}`,
      )
    return result.stdout.trim()
  }
  const head = async (): Promise<string | null> => {
    const result = await exec.run(["rev-parse", "--verify", "-q", "HEAD"], { cwd: root, timeoutMs: TIMEOUT_MS })
    return result.code === 0 ? result.stdout.trim() : null
  }
  const treeOnto = async (parent: string | null, paths: readonly string[]): Promise<string> => {
    return privateTree(gitDir, run, parent, async (git, writeTree) => {
      // A path on disk is staged as is; a missing one is removed from the index if tracked and is a
      // no-op otherwise. `git add` on a path in neither HEAD nor the working tree exits 128, which
      // once wedged a device that received a create and a delete of a file it never had.
      const present: string[] = []
      const missing: string[] = []
      for (const path of paths) (existsSync(join(root, path)) ? present : missing).push(path)
      if (present.length > 0) await withGitLockRetry(() => git([LITERAL, "add", "-A", "--", ...present]))
      if (missing.length > 0) await git([LITERAL, "rm", "--cached", "-q", "--ignore-unmatch", "--", ...missing])
      return writeTree()
    })
  }
  return {
    root,
    gitDir,
    head,
    headTree: () => run(["rev-parse", "HEAD^{tree}"]),
    stageTree: async (paths) => treeOnto(await head(), paths),
    async commit(paths, message) {
      const author = {
        GIT_AUTHOR_NAME: SYNC_AUTHOR.name,
        GIT_AUTHOR_EMAIL: SYNC_AUTHOR.email,
        GIT_COMMITTER_NAME: SYNC_AUTHOR.name,
        GIT_COMMITTER_EMAIL: SYNC_AUTHOR.email,
      }
      for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
        const parent = await head()
        const tree = await treeOnto(parent, paths)
        const commit = await commitTree(run, tree, parent === null ? [] : [parent], message, author)
        // A lock file a crashed writer left behind goes through the same recovery as a memory write:
        // reclaimed when its owner is proven dead, otherwise surfaced as StrandedGitLockError.
        const moved = await withStrandedGitLockRecovery(root, () =>
          compareAndSwapHead(exec, root, TIMEOUT_MS, "omo-sync", commit, parent),
        )
        if (!moved) continue
        return commit
      }
      throw new SyncCommitError(`HEAD kept moving; the sync commit was not recorded after ${CAS_ATTEMPTS} attempts`)
    },
    async syncIndex(paths) {
      if (paths.length > 0)
        await withStrandedGitLockRecovery(root, () => run([LITERAL, "reset", "-q", "HEAD", "--", ...paths]))
    },
    async hasSyncCommit(range) {
      if ((await head()) === null) return false
      const trailers = await run([
        ...STABLE_LOG_OUTPUT,
        "log",
        `-${TRAILER_SCAN}`,
        "--format=%(trailers:key=Sync-Seq,valueonly)",
        "HEAD",
      ])
      return trailers.split("\n").includes(range)
    },
  }
}
