import {
  findOpenPrForBranch,
  formatErrorDetail,
  type GraphQlRunner,
  isAlreadyClosedError,
  isAlreadyDisarmedError,
  isBranchPropagationLagError,
  isPrAlreadyExistsError,
  observePr,
} from "./release-state-pr-observe.ts"

export type PrOpContext = {
  readonly repo: string
  readonly runGh: GraphQlRunner
  readonly ghPr: (...args: string[]) => string
  readonly matchesLease: () => boolean
  readonly sleep: (ms: number) => Promise<void>
  readonly delaysMs?: readonly number[]
}

export type EnsureResult = { readonly kind: "ok" } | { readonly kind: "stale" }

export type EnsurePrExistsResult =
  | { readonly kind: "ok"; readonly prNumber: number }
  | { readonly kind: "stale" }
  | { readonly kind: "timeout"; readonly reason: string }

export const DEFAULT_OP_DELAYS_MS = [1_000, 2_000, 3_000, 5_000, 5_000, 10_000, 10_000, 10_000] as const

export async function ensureDisarmed(ctx: PrOpContext & { readonly prNumber: number }): Promise<EnsureResult> {
  const delaysMs = ctx.delaysMs ?? DEFAULT_OP_DELAYS_MS
  const obs = await observePr({
    repo: ctx.repo,
    prNumber: ctx.prNumber,
    runGh: ctx.runGh,
    matchesLease: ctx.matchesLease,
    sleep: ctx.sleep,
    delaysMs,
  })
  if (obs.kind === "stale") return { kind: "stale" }
  if (obs.pr.state !== "OPEN" || !obs.pr.armed) return { kind: "ok" }
  try {
    ctx.ghPr("merge", String(ctx.prNumber), "--disable-auto")
    return { kind: "ok" }
  } catch (error) {
    if (!ctx.matchesLease()) return { kind: "stale" }
    if (!isAlreadyDisarmedError(error)) throw error
    const recheck = await observePr({
      repo: ctx.repo,
      prNumber: ctx.prNumber,
      runGh: ctx.runGh,
      matchesLease: ctx.matchesLease,
      sleep: ctx.sleep,
      delaysMs,
    })
    if (recheck.kind === "stale") return { kind: "stale" }
    if (recheck.pr.state !== "OPEN" || !recheck.pr.armed) return { kind: "ok" }
    throw error
  }
}

export async function ensureClosed(
  ctx: PrOpContext & { readonly prNumber: number; readonly reason: string },
): Promise<EnsureResult> {
  const delaysMs = ctx.delaysMs ?? DEFAULT_OP_DELAYS_MS
  const obs = await observePr({
    repo: ctx.repo,
    prNumber: ctx.prNumber,
    runGh: ctx.runGh,
    matchesLease: ctx.matchesLease,
    sleep: ctx.sleep,
    delaysMs,
  })
  if (obs.kind === "stale") return { kind: "stale" }
  if (obs.pr.state !== "OPEN") return { kind: "ok" }
  if (obs.pr.armed) {
    if (!ctx.matchesLease()) return { kind: "stale" }
    const disarmed = await ensureDisarmed(ctx)
    if (disarmed.kind === "stale") return { kind: "stale" }
  }
  if (!ctx.matchesLease()) return { kind: "stale" }
  try {
    ctx.ghPr("close", String(ctx.prNumber), "--comment", ctx.reason)
    return { kind: "ok" }
  } catch (error) {
    if (!ctx.matchesLease()) return { kind: "stale" }
    if (!isAlreadyClosedError(error)) throw error
    const recheck = await observePr({
      repo: ctx.repo,
      prNumber: ctx.prNumber,
      runGh: ctx.runGh,
      matchesLease: ctx.matchesLease,
      sleep: ctx.sleep,
      delaysMs,
    })
    if (recheck.kind === "stale") return { kind: "stale" }
    if (recheck.pr.state !== "OPEN") return { kind: "ok" }
    throw error
  }
}

export async function ensurePrExists(
  ctx: PrOpContext & {
    readonly branch: string
    readonly tag: string
    readonly knownNumber?: number
  },
): Promise<EnsurePrExistsResult> {
  const delaysMs = ctx.delaysMs ?? DEFAULT_OP_DELAYS_MS
  if (ctx.knownNumber !== undefined) {
    const obs = await observePr({
      repo: ctx.repo,
      prNumber: ctx.knownNumber,
      runGh: ctx.runGh,
      matchesLease: ctx.matchesLease,
      sleep: ctx.sleep,
      delaysMs,
    })
    if (obs.kind === "stale") return { kind: "stale" }
    if (obs.pr.state === "OPEN") return { kind: "ok", prNumber: obs.pr.number }
  }

  const existing = await findOpenPrForBranch({
    repo: ctx.repo,
    branch: ctx.branch,
    runGh: ctx.runGh,
    matchesLease: ctx.matchesLease,
    sleep: ctx.sleep,
    delaysMs,
  })
  if (existing.kind === "stale") return { kind: "stale" }
  if (existing.pr) return { kind: "ok", prNumber: existing.pr.number }

  const maxAttempts = delaysMs.length + 1
  let lastReason = `unable to create PR for ${ctx.branch}`
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!ctx.matchesLease()) return { kind: "stale" }
    try {
      const created = ctx.ghPr(
        "create",
        "--base",
        "dev",
        "--head",
        ctx.branch,
        "--title",
        `release: ${ctx.tag}`,
        "--body",
        `Automated release-state PR for ${ctx.tag}. ${ctx.tag} is already published. This lands its verified release state on dev.`,
      )
      const prNumber = Number(created.split("/").at(-1))
      if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
        throw new Error(`missing PR number for ${ctx.branch}`)
      }
      return { kind: "ok", prNumber }
    } catch (error) {
      if (!ctx.matchesLease()) return { kind: "stale" }
      if (isPrAlreadyExistsError(error)) {
        const recovered = await findOpenPrForBranch({
          repo: ctx.repo,
          branch: ctx.branch,
          runGh: ctx.runGh,
          matchesLease: ctx.matchesLease,
          sleep: ctx.sleep,
          delaysMs,
        })
        if (recovered.kind === "stale") return { kind: "stale" }
        if (recovered.pr) return { kind: "ok", prNumber: recovered.pr.number }
      }
      if (!isBranchPropagationLagError(error)) throw error
      lastReason = formatErrorDetail(error)
      if (attempt < maxAttempts) {
        const delayMs = delaysMs[attempt - 1]
        if (delayMs !== undefined) await ctx.sleep(delayMs)
      }
    }
  }
  return { kind: "timeout", reason: lastReason }
}
