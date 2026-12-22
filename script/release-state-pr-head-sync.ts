import { DEFAULT_OP_DELAYS_MS, type PrOpContext } from "./release-state-pr-lifecycle.ts"
import {
  formatErrorDetail,
  isAlreadyArmedError,
  isRetryableAutoMergeError,
  observePr,
} from "./release-state-pr-observe.ts"

export const DEFAULT_HEAD_SYNC_DELAYS_MS = DEFAULT_OP_DELAYS_MS

class PrHeadConvergenceError extends Error {
  readonly prNumber: number
  readonly expectedHead: string
  readonly lastObservedHead: string
  readonly attempts: number

  constructor(params: {
    readonly prNumber: number
    readonly expectedHead: string
    readonly lastObservedHead: string
    readonly attempts: number
  }) {
    super(
      `PR #${params.prNumber} headRefOid did not converge to ${params.expectedHead} after ${params.attempts} attempts (last observed: ${params.lastObservedHead || "<empty>"})`,
    )
    this.name = "PrHeadConvergenceError"
    this.prNumber = params.prNumber
    this.expectedHead = params.expectedHead
    this.lastObservedHead = params.lastObservedHead
    this.attempts = params.attempts
  }
}

class PrAutoMergeHeadMismatchError extends Error {
  readonly prNumber: number
  readonly expectedHead: string
  readonly attempts: number

  constructor(params: {
    readonly prNumber: number
    readonly expectedHead: string
    readonly attempts: number
    readonly cause: unknown
  }) {
    super(
      `PR #${params.prNumber} auto-merge failed after ${params.attempts} attempts for expected head ${params.expectedHead}: ${formatErrorDetail(params.cause)}`,
      { cause: params.cause },
    )
    this.name = "PrAutoMergeHeadMismatchError"
    this.prNumber = params.prNumber
    this.expectedHead = params.expectedHead
    this.attempts = params.attempts
  }
}

export class PrNotMergeableError extends Error {
  readonly prNumber: number
  readonly mergeable: string

  constructor(params: { readonly prNumber: number; readonly mergeable: string }) {
    super(`PR #${params.prNumber} is not mergeable (mergeable=${params.mergeable})`)
    this.name = "PrNotMergeableError"
    this.prNumber = params.prNumber
    this.mergeable = params.mergeable
  }
}

export type EnsureArmedResult =
  | { readonly kind: "armed" }
  | { readonly kind: "stale"; readonly leaseMoved: true }
  | { readonly kind: "timeout"; readonly reason: string; readonly error: Error }

function assertNever(value: never): never {
  throw new Error(`Unexpected failure variant: ${String(value)}`)
}

type LastAttemptFailure =
  | { readonly kind: "head_not_converged"; readonly observed: string }
  | { readonly kind: "mergeable_unknown" }
  | { readonly kind: "merge_transient"; readonly error: unknown }

export async function ensureAutoMergeArmed(
  ctx: PrOpContext & { readonly prNumber: number; readonly landing: string },
): Promise<EnsureArmedResult> {
  const delaysMs = ctx.delaysMs ?? DEFAULT_HEAD_SYNC_DELAYS_MS
  const maxAttempts = delaysMs.length + 1
  let lastFailure: LastAttemptFailure = { kind: "head_not_converged", observed: "" }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!ctx.matchesLease()) return { kind: "stale", leaseMoved: true }
    const obs = await observePr({
      repo: ctx.repo,
      prNumber: ctx.prNumber,
      runGh: ctx.runGh,
      matchesLease: ctx.matchesLease,
      sleep: ctx.sleep,
      delaysMs,
    })
    if (obs.kind === "stale") return { kind: "stale", leaseMoved: true }
    const { pr } = obs
    if (pr.state === "MERGED") return { kind: "stale", leaseMoved: true }
    if (pr.state === "CLOSED") throw new Error(`PR #${ctx.prNumber} is closed and cannot be armed`)
    if (pr.headRefOid === ctx.landing && pr.armed) return { kind: "armed" }

    if (pr.headRefOid !== ctx.landing) {
      lastFailure = { kind: "head_not_converged", observed: pr.headRefOid }
    } else if (pr.mergeable === "CONFLICTING") {
      throw new PrNotMergeableError({ prNumber: ctx.prNumber, mergeable: pr.mergeable })
    } else if (pr.mergeable === "UNKNOWN") {
      lastFailure = { kind: "mergeable_unknown" }
    } else {
      if (!ctx.matchesLease()) return { kind: "stale", leaseMoved: true }
      try {
        ctx.ghPr(
          "merge",
          String(ctx.prNumber),
          "--merge",
          "--auto",
          "--match-head-commit",
          ctx.landing,
          "--delete-branch=false",
        )
        return { kind: "armed" }
      } catch (error) {
        if (!ctx.matchesLease()) return { kind: "stale", leaseMoved: true }
        if (isAlreadyArmedError(error)) {
          const recheck = await observePr({
            repo: ctx.repo,
            prNumber: ctx.prNumber,
            runGh: ctx.runGh,
            matchesLease: ctx.matchesLease,
            sleep: ctx.sleep,
            delaysMs,
          })
          if (recheck.kind === "stale") return { kind: "stale", leaseMoved: true }
          if (recheck.pr.headRefOid === ctx.landing && recheck.pr.armed) return { kind: "armed" }
        }
        if (!isRetryableAutoMergeError(error)) throw error
        lastFailure = { kind: "merge_transient", error }
      }
    }

    if (attempt < maxAttempts) {
      const delayMs = delaysMs[attempt - 1]
      if (delayMs !== undefined) await ctx.sleep(delayMs)
    }
  }

  switch (lastFailure.kind) {
    case "head_not_converged": {
      const error = new PrHeadConvergenceError({
        prNumber: ctx.prNumber,
        expectedHead: ctx.landing,
        lastObservedHead: lastFailure.observed,
        attempts: maxAttempts,
      })
      return { kind: "timeout", reason: error.message, error }
    }
    case "mergeable_unknown": {
      const error = new PrAutoMergeHeadMismatchError({
        prNumber: ctx.prNumber,
        expectedHead: ctx.landing,
        attempts: maxAttempts,
        cause: new Error(`PR #${ctx.prNumber} mergeable remained UNKNOWN`),
      })
      return { kind: "timeout", reason: error.message, error }
    }
    case "merge_transient": {
      const error = new PrAutoMergeHeadMismatchError({
        prNumber: ctx.prNumber,
        expectedHead: ctx.landing,
        attempts: maxAttempts,
        cause: lastFailure.error,
      })
      return { kind: "timeout", reason: error.message, error }
    }
    default:
      return assertNever(lastFailure)
  }
}
