import { existsSync } from "../fs/resilient"
import { rm } from "../fs/resilient"
import { resolve } from "node:path"
import type { GitExec } from "../git"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import { refusedPublication, type ReflectionCleanupReceipt, type ReflectionWorktree } from "./worktree"
import {
  DEFAULT_INDEX_LOCK_RETRY,
  isAncestor,
  optionalRevision,
  runGit as run,
  type IndexLockRetry,
} from "./worktree-integration-git"

export type { IndexLockRetry } from "./worktree-integration-git"

export interface ValidatedReflectionTip {
  /** Original child commits whose messages need a final check against the current log. */
  readonly messageTip?: string
  readonly tipSha: string
  readonly changedPaths: readonly string[]
  readonly dream?: {
    readonly proposalTipSha?: string
    readonly restoredPaths: readonly string[]
  }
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
  readonly reason?: "stale_dream" | "agreement_log_changed"
  readonly outcome: "merged" | "no_changes" | "parent_dirty" | "merge_conflict" | "failed"
  readonly integrationSha?: string
  readonly detail?: string
}

export type WriterLock = <T>(operation: () => Promise<T>) => Promise<T>

export interface ProbeReflectionIntegrationInput {
  readonly withWriterLock?: WriterLock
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
}

/** Legacy-only recovery for auto runs that predate durable validated-tip checkpoints. */
export async function probeLegacyAutoRunReceipt(
  worktree: ReflectionWorktree,
  runId: string,
): Promise<LegacyAutoRunReceiptProbe> {
  const head = await optionalRevision(worktree.exec, worktree.parent.dir, "HEAD")
  if (!head || existsSync(refusedPublication(worktree, runId))) return { status: "not_integrated" }
  const integrationSha = await findExactRunReceipt(worktree, head, runId)
  return integrationSha === null || !(await checkoutVerified(worktree, head))
    ? { status: "not_integrated" }
    : { status: "integrated", evidence: "receipt", integrationSha }
}

async function checkoutVerified(tree: ReflectionWorktree, head: string) {
  const { installed, publicationMarker } = await import("#memory-completion-links")
  return !existsSync(publicationMarker(tree)) && (await installed(tree, head))
}

export async function probeReflectionIntegration(
  worktree: ReflectionWorktree,
  input: ProbeReflectionIntegrationInput,
): Promise<ReflectionIntegrationProbe> {
  if (input.withWriterLock) {
    const { publicationMarker, resumePublication } = await import("#memory-completion-links")
    if (existsSync(publicationMarker(worktree)))
      await input.withWriterLock(() => resumePublication(worktree, DEFAULT_INDEX_LOCK_RETRY))
  }
  const head = await optionalRevision(worktree.exec, worktree.parent.dir, "HEAD")
  if (!head || existsSync(refusedPublication(worktree, input.runId))) return { status: "not_integrated" }
  if (input.mode === "auto") {
    const receipt = await findExactRunReceipt(worktree, head, input.runId, input.validatedTipSha)
    if (receipt !== null && (await checkoutVerified(worktree, head))) {
      return { status: "integrated", evidence: "receipt", integrationSha: receipt }
    }
  }

  if (
    (await isAncestor(worktree.exec, worktree.parent.dir, input.validatedTipSha, head)) &&
    (await checkoutVerified(worktree, head))
  )
    return { status: "integrated", evidence: "ancestry", integrationSha: head }
  return { status: "not_integrated" }
}

export async function integrateValidatedReflection(
  worktree: ReflectionWorktree,
  input: IntegrateValidatedReflectionInput,
): Promise<ReflectionIntegrationResult> {
  const retry = input.indexLockRetry ?? DEFAULT_INDEX_LOCK_RETRY
  return input.withWriterLock(async () => {
    const { resumePublication, healStrandedMerge, mergeValidatedTip } = await import("#memory-completion-links")
    await resumePublication(worktree, retry)
    if (existsSync(refusedPublication(worktree, input.runId)))
      return input.validated.dream
        ? { outcome: "no_changes", reason: "stale_dream" }
        : { outcome: "merge_conflict", detail: "An interrupted publication was withdrawn" }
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
    if (mergeHead !== null && mergeHead !== input.validated.tipSha) {
      return { outcome: "parent_dirty", detail: "Parent repository contains another interrupted merge" }
    }
    return mergeValidatedTip(worktree, { ...input, retry, owned: mergeHead !== null })
  })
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
  head: string,
  runId: string,
  validatedTipSha?: string,
): Promise<string | null> {
  const commits = await run(worktree.exec, worktree.parent.dir, ["rev-list", `${worktree.baseSha}..${head}`])
  if (commits.code !== 0) return null
  for (const commit of commits.stdout.split(/\r?\n/).filter(Boolean)) {
    if (!(await hasExactRunReceipt(worktree.exec, worktree.parent.dir, commit, runId))) continue
    if (
      validatedTipSha === undefined ||
      (await isAncestor(worktree.exec, worktree.parent.dir, validatedTipSha, commit))
    )
      return commit
  }
  return null
}

async function hasExactRunReceipt(exec: GitExec, cwd: string, commit: string, runId: string): Promise<boolean> {
  const trailers = await run(exec, cwd, [
    ...STABLE_LOG_OUTPUT,
    "show",
    "-s",
    "--format=%(trailers:key=Omo-Run,valueonly)",
    commit,
  ])
  return trailers.code === 0 && trailers.stdout.split(/\r?\n/).some((value) => value === runId)
}
