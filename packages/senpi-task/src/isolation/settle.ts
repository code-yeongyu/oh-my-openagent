import { existsSync } from "node:fs"
import { join, relative } from "node:path"

import type { IsolationMergeResult, TaskIsolationSpec } from "../state"
import { readBaseline } from "./baseline-store"
import type { CoreMergeResult, IsolationHandle, IsolationRuntime, WorktreeBaseline } from "./runtime"

/** The merge kinds whose changes did not land: the clone is renamed aside, or still in place if that failed. */
export const UNLANDED_KINDS: ReadonlySet<string> = new Set(["not-applied", "branch-merge-failed"])

export type SettleIsolationInput = {
  readonly runtime: IsolationRuntime
  readonly stateDir: string
  readonly taskId: string
  /** Where the artifacts go, when not beside the task's own. */
  readonly artifactsId?: string
  readonly isolation: TaskIsolationSpec
  /** Claim the right to change the parent after delta capture. Without a claim, only save artifacts. */
  readonly claimApply?: () => boolean
  readonly reason?: string
  readonly baseline?: WorktreeBaseline
  readonly handle?: IsolationHandle
  /** Whether the child may still write into the clone. Then it stays, for a second look (`saveLateWork`). */
  readonly childMayRun?: () => Promise<boolean>
}

export async function settleIsolation(input: SettleIsolationInput): Promise<IsolationMergeResult> {
  const started = Date.now()
  const baseline = input.baseline ?? readBaseline(input.stateDir, input.taskId)
  /** Nothing was saved from the clone, so it stays, marked so that no later sweep takes it. */
  const unsettled = (error: string): Promise<IsolationMergeResult> =>
    dispose(
      input,
      {
        kind: "retained",
        changesApplied: false,
        duration_ms: Date.now() - started,
        error,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      },
      "unsettled",
    )
  if (baseline === null) return unsettled("isolation baseline is unavailable; the clone is left for manual inspection")

  let core: CoreMergeResult
  try {
    const delta = await input.runtime.captureDelta(input.isolation.merged_dir, baseline)
    core = await input.runtime.merge({
      mode: input.isolation.mode,
      apply: input.isolation.apply && input.claimApply?.() === true,
      repoRoot: baseline.root.repoRoot,
      isolationDir: input.isolation.merged_dir,
      baseline,
      delta,
      id: input.artifactsId ?? input.taskId,
      artifactsDir: input.stateDir,
    })
  } catch (error) {
    return unsettled(error instanceof Error ? error.message : String(error))
  }

  const result = project(core, Date.now() - started, input.reason)
  if (result.omittedSubmodules !== undefined) return dispose(input, result, "submodule-changes")
  if (result.parkedWork !== undefined) return dispose(input, result, "parked-work")
  if (UNLANDED_KINDS.has(result.kind)) return dispose(input, result, result.kind)
  if ((await input.childMayRun?.()) === true) return { ...result, childMayRun: true }
  return dispose(input, result, undefined)
}

/** Without `keep`, the reason to keep the clone, it is removed. */
async function dispose(
  input: SettleIsolationInput,
  result: IsolationMergeResult,
  keep: string | undefined,
): Promise<IsolationMergeResult> {
  try {
    const retainedDir = await disposeWorkspace(input, keep)
    return retainedDir === undefined ? result : { ...result, retainedDir }
  } catch (error) {
    // The merge already finished. A busy workspace cannot undo changes in the parent.
    const message = error instanceof Error ? error.message : String(error)
    const warning = `Workspace disposal failed: ${message}`
    return {
      ...result,
      ...(keep !== undefined && existsSync(input.isolation.merged_dir)
        ? { retainedDir: input.isolation.merged_dir }
        : {}),
      error: result.error ? `${result.error}\n${warning}` : warning,
    }
  }
}

function project(core: CoreMergeResult, durationMs: number, reason: string | undefined): IsolationMergeResult {
  return {
    kind: core.kind,
    changesApplied: core.changes_applied,
    duration_ms: durationMs,
    summaryPath: core.summary_path,
    filesChanged: core.files_changed,
    ...(core.patch_path === undefined ? {} : { patchPath: core.patch_path }),
    ...(core.nested_patch_paths === undefined ? {} : { nestedPatchPaths: core.nested_patch_paths }),
    ...(core.omitted_submodules === undefined ? {} : { omittedSubmodules: core.omitted_submodules }),
    ...(core.parked_work === undefined ? {} : { parkedWork: core.parked_work }),
    ...(core.branch_name === undefined ? {} : { branchName: core.branch_name }),
    ...(core.partial === undefined ? {} : { partial: core.partial }),
    ...(core.conflict === undefined ? {} : { conflict: core.conflict }),
    ...(core.manual_command === undefined ? {} : { manualCommand: core.manual_command }),
    ...(core.warning === undefined ? {} : { error: core.warning }),
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * A clone whose changes could not land is the user's only copy of that work, so it is renamed aside
 * instead of deleted, and the new place of the checkout is returned. Without a handle (a crash
 * salvaged by a later process) any other clone is left alone: the startup sweep owns reclamation once
 * the dead owner is proven.
 */
async function disposeWorkspace(input: SettleIsolationInput, keep: string | undefined): Promise<string | undefined> {
  const { base_dir: baseDir, merged_dir: mergedDir, backend } = input.isolation
  if (keep !== undefined) {
    const retained = await input.runtime.retain({ baseDir, backend }, keep)
    return join(retained, relative(baseDir, mergedDir))
  }
  try {
    await input.runtime.markSaved(baseDir)
  } finally {
    // On a full disk the mark fails, and removing the clone is what helps.
    if (input.handle !== undefined) await input.runtime.cleanup(input.handle)
  }
  return undefined
}
