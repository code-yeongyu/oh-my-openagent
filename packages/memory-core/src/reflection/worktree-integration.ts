import { existsSync } from "../fs/resilient"
import { rm } from "../fs/resilient"
import { resolve } from "node:path"
import type { GitExec } from "../git"
import { describeDirtyParent } from "../git/porcelain"
import { validateCompletion } from "./completion-validation"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import type { ReflectionCleanupReceipt, ReflectionWorktree } from "./worktree"
import {
  DEFAULT_INDEX_LOCK_RETRY,
  gitOrThrow as git,
  isAncestor,
  optionalRevision,
  retryOnIndexLock,
  runGit as run,
  type IndexLockRetry,
} from "./worktree-integration-git"
import { healStrandedMerge } from "./worktree-integration-heal"
import { BASE_REPLACED_REASON, mergeValidatedTip } from "./worktree-integration-merge"

export type { IndexLockRetry } from "./worktree-integration-git"
export { BASE_REPLACED_REASON } from "./worktree-integration-merge"

export interface ValidatedReflectionTip {
  readonly tipSha: string
  readonly changedPaths: readonly string[]
}

export type ReflectionIntegrationMode = "auto" | "integration"

export type ReflectionIntegrationProbe =
  | {
      readonly status: "integrated"
      readonly evidence: "receipt" | "ancestry"
      readonly integrationSha: string
    }
  | { readonly status: "not_integrated" }

export type LegacyAutoRunReceiptProbe =
  | { readonly status: "integrated"; readonly evidence: "receipt"; readonly integrationSha: string }
  | { readonly status: "not_integrated" }

export interface ReflectionIntegrationResult {
  readonly outcome: "merged" | "no_changes" | "parent_dirty" | "merge_conflict" | "failed"
  /** `base_replaced`: the parent's history no longer contains the run's base; never the run's own fault. */
  readonly reason?: typeof BASE_REPLACED_REASON
  readonly integrationSha?: string
  readonly detail?: string
  readonly conflictPaths?: readonly string[]
}

export type WriterLock = <T>(operation: () => Promise<T>) => Promise<T>

export interface ProbeReflectionIntegrationInput {
  readonly mode: ReflectionIntegrationMode
  readonly runId: string
  readonly validatedTipSha: string
}

export interface IntegrateValidatedReflectionInput {
  readonly mode: ReflectionIntegrationMode
  readonly runId: string
  readonly summary: string
  readonly validated: ValidatedReflectionTip
  readonly withWriterLock: WriterLock
  /** How long a held index.lock is waited out; tests inject the sleep. */
  readonly indexLockRetry?: IndexLockRetry
  /** Re-apply the run on a replaced parent history (default on); off, such a run always ends `base_replaced`. */
  readonly rebaseOnReplacedBase?: boolean
}

/** Legacy-only recovery for auto runs that predate durable validated-tip checkpoints. */
export async function probeLegacyAutoRunReceipt(
  worktree: ReflectionWorktree,
  runId: string,
): Promise<LegacyAutoRunReceiptProbe> {
  const integrationSha = await findExactRunReceipt(worktree, runId)
  return integrationSha === null
    ? { status: "not_integrated" }
    : { status: "integrated", evidence: "receipt", integrationSha }
}

export async function probeReflectionIntegration(
  worktree: ReflectionWorktree,
  input: ProbeReflectionIntegrationInput,
): Promise<ReflectionIntegrationProbe> {
  if (input.mode === "auto") {
    const receipt = await findExactRunReceipt(worktree, input.runId, input.validatedTipSha)
    if (receipt !== null) {
      return { status: "integrated", evidence: "receipt", integrationSha: receipt }
    }
  }

  if (await isAncestor(worktree.exec, worktree.parent.dir, input.validatedTipSha, "HEAD")) {
    const head = await git(worktree.exec, worktree.parent.dir, ["rev-parse", "--verify", "HEAD"])
    return { status: "integrated", evidence: "ancestry", integrationSha: head.stdout.trim() }
  }
  return { status: "not_integrated" }
}

export async function integrateValidatedReflection(
  worktree: ReflectionWorktree,
  input: IntegrateValidatedReflectionInput,
): Promise<ReflectionIntegrationResult> {
  const retry = input.indexLockRetry ?? DEFAULT_INDEX_LOCK_RETRY
  return input.withWriterLock(async () => {
    await healStrandedMerge(worktree, retry)
    const existing = await probeReflectionIntegration(worktree, {
      mode: input.mode,
      runId: input.runId,
      validatedTipSha: input.validated.tipSha,
    })
    if (existing.status === "integrated") {
      return { outcome: "merged", integrationSha: existing.integrationSha }
    }
    if (input.mode === "integration") {
      return { outcome: "failed", detail: "Reflection branch tip is not reachable from parent HEAD" }
    }

    const mergeHead = await optionalRevision(worktree.exec, worktree.parent.dir, "MERGE_HEAD")
    if (mergeHead === input.validated.tipSha) {
      const aborted = await retryOnIndexLock(retry, () => run(worktree.exec, worktree.parent.dir, ["merge", "--abort"]))
      if (aborted.code !== 0) {
        return { outcome: "failed", detail: aborted.stderr.trim() || "Owned reflection merge could not be aborted" }
      }
    } else if (mergeHead !== null) {
      return { outcome: "parent_dirty", detail: "Parent repository contains another interrupted merge" }
    }

    const parentStatus = (await worktree.parent.status()).trim()
    if (parentStatus) {
      return { outcome: "parent_dirty", detail: describeDirtyParent(parentStatus) }
    }

    if (await isAncestor(worktree.exec, worktree.parent.dir, worktree.baseSha, "HEAD")) {
      return mergeValidatedTip(worktree, {
        runId: input.runId,
        summary: input.summary,
        tipSha: input.validated.tipSha,
        retry,
      })
    }
    // The replay and purge guard run only after a history replacement; bundles that map `#memory-rebase-replaced`
    // (omo-senpi's omo.js) load them from a sidecar.
    const { rebaseOntoReplacedBase } = await import("#memory-rebase-replaced")
    const enabled = input.rebaseOnReplacedBase ?? true
    const rebased = await rebaseOntoReplacedBase(worktree, input.validated.tipSha, enabled, validateCompletion)
    if (rebased.status === "dropped") {
      return { outcome: "no_changes", reason: BASE_REPLACED_REASON, detail: rebased.detail }
    }
    return mergeValidatedTip(rebased.worktree, {
      runId: input.runId,
      summary: input.summary,
      tipSha: rebased.tipSha,
      rebasedFrom: input.validated.tipSha,
      retry,
    })
  })
}

const CONFLICT_PATHS_SHOWN = 3

/** Keep the existing text detail for consumers that don't use the typed paths. */
function summarizeConflictPaths(paths: readonly string[]): string {
  const shown = paths
    .slice(0, CONFLICT_PATHS_SHOWN)
    .map((path) => path.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, "�"))
    .join(", ")
  return paths.length > CONFLICT_PATHS_SHOWN ? `${shown} (+${paths.length - CONFLICT_PATHS_SHOWN} more)` : shown
}

export async function cleanupReflectionWorktree(worktree: ReflectionWorktree): Promise<ReflectionCleanupReceipt> {
  await worktree.parent.worktreeRemove(worktree.dir, true).catch(() => undefined)
  await rm(worktree.dir, { recursive: true, force: true }).catch(() => undefined)
  await run(worktree.exec, worktree.parent.dir, ["worktree", "prune"])
  await run(worktree.exec, worktree.parent.dir, ["branch", "-D", worktree.branch])
  const listed = await run(worktree.exec, worktree.parent.dir, ["worktree", "list", "--porcelain"])
  const branchRef = await run(worktree.exec, worktree.parent.dir, [
    "show-ref",
    "--verify",
    `refs/heads/${worktree.branch}`,
  ])
  return {
    worktreeRemoved:
      !existsSync(worktree.dir) && !listed.stdout.split(/\r?\n/).includes(`worktree ${resolve(worktree.dir)}`),
    branchRemoved: branchRef.code !== 0,
  }
}

async function findExactRunReceipt(
  worktree: ReflectionWorktree,
  runId: string,
  validatedTipSha?: string,
): Promise<string | null> {
  const commits = await run(worktree.exec, worktree.parent.dir, ["rev-list", `${worktree.baseSha}..HEAD`])
  if (commits.code !== 0) return null
  for (const commit of commits.stdout.split(/\r?\n/).filter(Boolean)) {
    if (!(await trailerValues(worktree.exec, worktree.parent.dir, commit, "Omo-Run")).includes(runId)) continue
    if (
      validatedTipSha === undefined ||
      (await isAncestor(worktree.exec, worktree.parent.dir, validatedTipSha, commit)) ||
      (await trailerValues(worktree.exec, worktree.parent.dir, commit, "Omo-Rebased-From")).includes(validatedTipSha)
    )
      return commit
  }
  return null
}

async function trailerValues(exec: GitExec, cwd: string, commit: string, key: string): Promise<readonly string[]> {
  const shown = await run(exec, cwd, [
    ...STABLE_LOG_OUTPUT,
    "show",
    "-s",
    `--format=%(trailers:key=${key},valueonly)`,
    commit,
  ])
  return shown.code === 0 ? shown.stdout.split(/\r?\n/) : []
}
