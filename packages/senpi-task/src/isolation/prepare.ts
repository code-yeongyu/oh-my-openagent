import type { IsolationBackendKind } from "@oh-my-opencode/omo-config-core"

import type { ChildContextOrigin, TaskIsolationSpec } from "../state"
import { writeBaseline } from "./baseline-store"
import type { IsolationHandle, IsolationRuntime, WorktreeBaseline } from "./runtime"

export type IsolationPreparation =
  | {
      readonly ok: true
      readonly handle: IsolationHandle
      readonly baseline: WorktreeBaseline
      readonly origin: ChildContextOrigin
      readonly spec: TaskIsolationSpec
    }
  | { readonly ok: false; readonly reason: string }

export type PrepareIsolationInput = {
  readonly runtime: IsolationRuntime
  readonly cwd: string
  readonly taskId: string
  readonly stateDir: string
  readonly backend: IsolationBackendKind
  readonly mode: "patch" | "branch"
  readonly apply: boolean
  readonly hostPid: number
}

/**
 * Build the child's sandbox BEFORE the record is committed to a launch: a repository that cannot be
 * cloned must refuse the spawn, never silently run the child against the parent checkout, because
 * "isolated" is a safety promise the caller relies on.
 */
export async function prepareIsolation(input: PrepareIsolationInput): Promise<IsolationPreparation> {
  const repoRoot = await input.runtime.resolveRepoRoot(input.cwd)
  if (repoRoot === null) return { ok: false, reason: "not a git checkout" }

  let baseline: WorktreeBaseline
  try {
    baseline = await input.runtime.captureBaseline(repoRoot)
  } catch (error) {
    return { ok: false, reason: `baseline capture failed: ${message(error)}` }
  }

  let handle: IsolationHandle
  try {
    handle = await input.runtime.ensure({
      repoRoot,
      id: input.taskId,
      preferred: input.backend,
      owner: { host: { pid: input.hostPid } },
    })
  } catch (error) {
    return { ok: false, reason: message(error) }
  }

  // Before anything compares the clone with the baseline.
  try {
    baseline = await input.runtime.dropUnclonedIgnoredRepos(handle.mergedDir, baseline)
  } catch (error) {
    return refuse(input.runtime, handle, `baseline could not be matched to the clone: ${message(error)}`)
  }

  // Settlement attributes every difference between the baseline and the clone to the child and
  // applies it to the parent. A clone that already differs before the child runs would overwrite
  // parent work the child never touched, so it is refused before the child starts.
  let drift: Awaited<ReturnType<IsolationRuntime["captureDelta"]>>
  try {
    drift = await input.runtime.captureDelta(handle.mergedDir, baseline)
  } catch (error) {
    return refuse(input.runtime, handle, `the prepared clone could not be verified: ${message(error)}`)
  }
  if (drift.rootPatch.trim() || drift.nestedPatches.some((nested) => nested.patch.trim())) {
    const paths = [...(drift.rootPatch.trim() ? ["."] : []), ...drift.nestedPatches.map((n) => n.relativePath)]
    return refuse(
      input.runtime,
      handle,
      `${CLONE_BASELINE_MISMATCH}: the prepared clone differs from the parent checkout it was captured from (${paths.join(", ")})`,
    )
  }

  try {
    baseline = await input.runtime.recordSubmodules(baseline, handle.mergedDir)
    writeBaseline(input.stateDir, input.taskId, baseline)
  } catch (error) {
    return refuse(input.runtime, handle, `baseline could not be completed: ${message(error)}`)
  }

  return {
    ok: true,
    handle,
    baseline,
    origin: { cwd: input.cwd, repoRoot },
    spec: {
      backend: handle.backend,
      fell_back: handle.fellBack,
      merged_dir: handle.mergedDir,
      base_dir: handle.baseDir,
      mode: input.mode,
      apply: input.apply,
    },
  }
}

/** Machine-readable prefix of the refusal for a clone that does not match its baseline. */
export const CLONE_BASELINE_MISMATCH = "clone_baseline_mismatch"

/**
 * Refuse after the clone exists. The child never ran, so the clone holds no unique work and is marked
 * saved: if its teardown fails, the stale sweep may still remove it once this host is gone. The
 * refusal names the leftover's path, so it can also be found and removed by hand.
 */
async function refuse(
  runtime: IsolationRuntime,
  handle: IsolationHandle,
  reason: string,
): Promise<IsolationPreparation> {
  await runtime.markSaved(handle.baseDir).catch(() => undefined)
  try {
    await runtime.cleanup(handle)
    return { ok: false, reason }
  } catch (error) {
    return { ok: false, reason: `${reason}; the clone at ${handle.baseDir} could not be removed: ${message(error)}` }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
