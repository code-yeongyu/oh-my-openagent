import {
  probeLegacyAutoRunReceipt,
  recordDreamBudgetMiss,
  validateDreamTokenBudget,
  type ReflectionWorktree,
  type ValidatedReflectionTip,
} from "@oh-my-opencode/memory-core"
import { writeFile } from "@oh-my-opencode/memory-core/fs"
import { estimateSystemTokens } from "../commands/tokens"
import { committedSystemProjection, isSystemMarkdown } from "../status"
import type { ReservationRunLedger } from "./reservation-run-ledger"
import type { DurableFinalizationDecision, RunFinalizationContext } from "./run-finalization-types"

export async function writeSystemTokenEstimate(repoDir: string, destination: string): Promise<void> {
  const estimate = await estimateSystemTokens(repoDir)
  await writeFile(
    destination,
    `${JSON.stringify({ totalTokens: estimate.totalTokens, files: estimate.files }, null, 2)}\n`,
    "utf8",
  )
}

/**
 * The committed system/ estimate against the run's target (#15054). Every dream owns the target, merged or
 * not, except a document-maintenance dream that may only touch its target doc. A reflection is held to it
 * only when it changed system/ and grew it: one that leaves system/ alone or shrinks it is not the cause.
 */
export async function validateSystemBudget(
  context: RunFinalizationContext,
  ledger: ReservationRunLedger,
  worktree: ReflectionWorktree,
  validated: ValidatedReflectionTip,
  revision: string | undefined,
  finishedAt: string,
): Promise<Pick<DurableFinalizationDecision, "reason" | "detail">> {
  if (ledger.systemTokenTarget === undefined) return {}
  if (ledger.kind !== "dream") {
    if (!validated.changedPaths.some(isSystemMarkdown)) return {}
    const asOfMs = context.now()
    const estimate = await estimateSystemTokens(context.identity.paths.repo, asOfMs)
    if (estimate.totalTokens < ledger.systemTokenTarget) return {}
    const base = Math.ceil((await committedSystemProjection(worktree.parent, ledger.baseSha, asOfMs)).totalBytes / 4)
    if (estimate.totalTokens <= base) return {}
    return {
      reason: "budget_not_met",
      detail: `Reflection grew committed system/ from ${base} to ${estimate.totalTokens} tokens; target is below ${ledger.systemTokenTarget} tokens`,
    }
  }
  if (ledger.origin === undefined || ledger.targetDoc !== undefined || revision === undefined) return {}
  const projection = await committedSystemProjection(worktree.parent, revision, context.now())
  const validation = validateDreamTokenBudget({
    origin: ledger.origin,
    totalTokens: Math.ceil(projection.totalBytes / 4),
    targetTokens: ledger.systemTokenTarget,
  })
  if (validation.status === "budget_not_met") {
    try {
      // Integration may have raced another writer. Ancestry alone only proves reachability,
      // and its HEAD may include changes made after this dream.
      if (revision !== ledger.baseSha) {
        const receipt = await probeLegacyAutoRunReceipt(worktree, ledger.runId)
        if (receipt.status !== "integrated" || receipt.integrationSha !== revision) return {}
      }
      const files = projection
        .fileSizes()
        .map(({ path, bytes }) => ({ path, tokens: Math.ceil(bytes / 4) }))
        .sort((a, b) => b.tokens - a.tokens || a.path.localeCompare(b.path))
        .slice(0, 3)
      const matched = await recordDreamBudgetMiss(
        context.identity.paths,
        revision === ledger.baseSha ? "HEAD" : revision,
        validated.tipSha,
        {
          totalTokens: validation.totalTokens,
          targetTokens: validation.targetTokens,
          files,
          at: finishedAt,
        },
      )
      if (!matched) return {}
    } catch (error) {
      console.warn("Could not record dream budget miss", error)
    }
    return { reason: "budget_not_met", detail: validation.detail }
  }
  return {
    detail: `Committed system/ estimate is ${validation.totalTokens} tokens; dream target is below ${validation.targetTokens} tokens`,
  }
}
