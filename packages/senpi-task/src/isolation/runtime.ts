import { omoHomeDir, userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { existsSync } from "node:fs"
import { join } from "node:path"

import {
  ApfsBackend,
  BlockCloneBackend,
  BtrfsBackend,
  OverlayfsBackend,
  RcopyBackend,
  ReflinkBackend,
  ZfsBackend,
  captureBaseline,
  captureDeltaPatch,
  cleanupIsolation,
  dropUnclonedIgnoredRepos,
  ensureIsolation,
  markIsolationSaved,
  mergeIsolatedChanges,
  retainIsolation,
  runGit,
  readOwnerLiveness,
  reclaimIsolation,
  sweepStaleIsolations,
  withSubmoduleStates,
  writeOwnerMarker,
  type DeltaPatchResult,
  type IsolationBackend,
  type IsolationHandle,
  type IsolationMergeOptions,
  type IsolationMergeResult as CoreMergeResult,
  type IsolationOwner,
  type OwnerProbe,
  type SweepResult,
  type WorktreeBaseline,
} from "@oh-my-opencode/isolation-core"
import type { IsolationBackendKind } from "@oh-my-opencode/omo-config-core"

export type { CoreMergeResult, IsolationHandle, IsolationOwner, OwnerProbe, SweepResult, WorktreeBaseline }

export type EnsureInput = {
  readonly repoRoot: string
  readonly id: string
  readonly preferred: IsolationBackendKind
  readonly owner?: IsolationOwner
}

/** What it takes to find a clone again; a handle has both, and so does a task record. */
export type IsolationWorkspace = { readonly baseDir: string; readonly backend: IsolationBackendKind }

/**
 * The isolation capability the task manager consumes, as a port. The production object below is the
 * real isolation-core; tests inject the same object with a temp `homeDir` so a clone never lands in
 * the developer's `~/.omo/wt`, and fake `probe`s so a sweep decision is deterministic.
 */
export type IsolationRuntime = {
  /** The git checkout that owns `cwd`, or null when `cwd` is not inside a git repository. */
  resolveRepoRoot(cwd: string): Promise<string | null>
  captureBaseline(repoRoot: string): Promise<WorktreeBaseline>
  ensure(input: EnsureInput): Promise<IsolationHandle>
  /** Drop ignored nested repositories the clone never received; run before the child starts. */
  dropUnclonedIgnoredRepos(isolationDir: string, baseline: WorktreeBaseline): Promise<WorktreeBaseline>
  /** Adds the state of the clone's submodules, so that the delta can name the ones the child changed. */
  recordSubmodules(baseline: WorktreeBaseline, mergedDir: string): Promise<WorktreeBaseline>
  captureDelta(mergedDir: string, baseline: WorktreeBaseline): Promise<DeltaPatchResult>
  merge(options: IsolationMergeOptions): Promise<CoreMergeResult>
  cleanup(handle: IsolationHandle): Promise<void>
  retain(workspace: IsolationWorkspace, reason: string): Promise<string>
  /** Re-stamp ownership once the child's identity (pid or host session) is known. */
  writeOwner(baseDir: string, id: string, owner: IsolationOwner): Promise<void>
  /** Whether an owner stamped on a clone still runs, or nobody can tell. */
  mayStillWrite(baseDir: string, probe: OwnerProbe): Promise<boolean>
  /** Records in a clone that its work is saved, so that the sweep of any project may remove it. */
  markSaved(baseDir: string): Promise<void>
  /** Removes abandoned clones whose work is proven saved: by their own mark, or by the caller's records in `saved`. */
  sweep(roots: readonly string[], probe: OwnerProbe, saved?: ReadonlySet<string>): Promise<SweepResult>
  /** Remove one clone stamped for `id` whose owner the caller has proven finished; any other path is left alone. */
  reclaim(baseDir: string, id: string): Promise<void>
  /** Where THIS runtime places clones; the startup sweep scans these plus any root seen on a record. */
  readonly sweepRoots: readonly string[]
}

/** Every backend this platform could pick, so a sweep can also tear down a clone it did not create. */
export function isolationBackends(): readonly IsolationBackend[] {
  return [
    new ApfsBackend(),
    new BtrfsBackend(),
    new ZfsBackend(),
    new ReflinkBackend(),
    new OverlayfsBackend(),
    new BlockCloneBackend(),
    new RcopyBackend(),
  ]
}

export function createIsolationRuntime(options: { readonly homeDir?: string } = {}): IsolationRuntime {
  const homeDir = options.homeDir ?? userHomeDir()
  const backends = isolationBackends()
  return {
    async resolveRepoRoot(cwd) {
      try {
        const { stdout } = await runGit(["rev-parse", "--show-toplevel"], { cwd })
        const root = stdout.toString().trim()
        return root.length === 0 ? null : root
      } catch {
        return null
      }
    },
    captureBaseline: (repoRoot) => captureBaseline(repoRoot),
    ensure: (input) =>
      ensureIsolation({
        repoRoot: input.repoRoot,
        id: input.id,
        preferred: input.preferred,
        backends,
        homeDir,
        ...(input.owner === undefined ? {} : { owner: input.owner }),
      }),
    dropUnclonedIgnoredRepos: (dir, baseline) => dropUnclonedIgnoredRepos(dir, baseline),
    recordSubmodules: (baseline, mergedDir) => withSubmoduleStates(baseline, mergedDir),
    captureDelta: (mergedDir, baseline) => captureDeltaPatch(mergedDir, baseline),
    merge: (mergeOptions) => mergeIsolatedChanges(mergeOptions),
    cleanup: (handle) => cleanupIsolation(handle),
    retain: ({ baseDir, backend: kind }, reason) => {
      const backend = backends.find((candidate) => candidate.kind === kind)
      return retainIsolation({ baseDir, relocate: backend?.relocate?.bind(backend) }, reason)
    },
    writeOwner: (baseDir, id, owner) => writeOwnerMarker(baseDir, id, owner),
    mayStillWrite: async (baseDir, probe) =>
      existsSync(baseDir) && ["live", "unknown"].includes(await readOwnerLiveness(baseDir, probe)),
    markSaved: (baseDir) => markIsolationSaved(baseDir),
    sweep: (roots, probe, saved) => sweepStaleIsolations(roots, { backends, probe, ...(saved ? { saved } : {}) }),
    reclaim: (baseDir, id) => reclaimIsolation(baseDir, id, backends),
    sweepRoots: [join(omoHomeDir(process.env, homeDir), "wt")],
  }
}
