import { mkdir } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import { maybeKillAt } from "@oh-my-opencode/memory-core"

import { emitMemoryReceipt, runOutcomeReceipt } from "../receipts-port"
import { ensureReflectionCompletion, readReflectionCompletion } from "./completion"
import { classifyReflectionFailure } from "./failure-policy"
import { readReflectionHealth } from "./health"
import { REFLECTION_HOST_STOPPING } from "./launcher-identity"
import { ledgerCompletionRecord, resolveCompletionIdentity } from "./run-completion-record"
import { readRunJson, unlinkRunArtifact, updateRunLedger, writeRunJsonAtomic } from "./run-artifacts"
import type {
  DurableFinalizationDecision,
  ReservationRunResult,
  RunFinalizationContext,
} from "./run-finalization-types"
import { parseReservationRunLedger, type ReservationRunLedger } from "./reservation-run-ledger"

export async function settleReservationRun(
  context: RunFinalizationContext,
  runDir: string,
  inputLedger: ReservationRunLedger,
  decision: DurableFinalizationDecision,
): Promise<ReservationRunResult> {
  const ledgerPath = join(runDir, "ledger.json")
  const current = parseReservationRunLedger(await readRunJson<unknown>(ledgerPath))
  if (current.runId !== inputLedger.runId) throw new Error("Finalization ledger run id changed")
  const finalizedAt = current.finalizedAt ?? new Date(context.now()).toISOString()
  const allEntriesDropped = decision.outcome === "no_changes" && (decision.droppedCount ?? 0) > 0
  await updateRunLedger(ledgerPath, {
    finalizeOutcome: decision.outcome,
    ...(decision.reason === undefined ? {} : { finalizeReason: decision.reason }),
    ...(decision.detail === undefined ? {} : { finalizeDetail: decision.detail }),
    ...(decision.integrationSha === undefined ? {} : { integrationSha: decision.integrationSha }),
    finalizedAt,
  })

  const active = (await context.reservation.readState()).active
  const completionsDir = join(context.identity.paths.reflection, "completions")
  const existing = await readReflectionCompletion(completionsDir, current.runId)
  const identity = await resolveCompletionIdentity(runDir, current, active, existing)
  const staleDreamCount =
    existing === null && current.kind === "dream"
      ? await recordDreamAttempt(
          context.identity.paths.runtime,
          current.runId,
          finalizedAt,
          decision.reason === "stale_dream",
        )
      : undefined
  const notifyDirtyParent = existing === null && (await recordHold(context, current, decision))
  let launch
  let park
  if (active?.runId === current.runId) {
    const deferred = decision.reason === REFLECTION_HOST_STOPPING || decision.reason === "stale_dream"
    const failure = deferred ? undefined : classifyReflectionFailure(decision)
    const transition = await context.reservation.complete(
      current.runId,
      decision.outcome,
      deferred
        ? { deferPending: true }
        : allEntriesDropped
          ? { allEntriesDropped }
          : failure === undefined
            ? undefined
            : { failure },
    )
    if (transition.launch !== undefined) context.launch?.(transition.launch)
    launch = transition.launch
    park = transition.park
  }

  // A durable record is the authority for its run id. Rebuilding one from the ledger folds in
  // launch-dependent values (the current failure streak, `now()` when the ledger lacks a
  // finalizedAt), so a replayed settlement can never reproduce it byte for byte; comparing
  // would throw before final.json lands and the reconcile pass would replay this directory
  // on every launch (#8437). Adopt it and finish the terminal artifacts instead.
  const healthBefore = existing === null ? await readReflectionHealth(completionsDir) : undefined
  const completion =
    existing ??
    (await ensureReflectionCompletion(
      completionsDir,
      ledgerCompletionRecord({
        context,
        current,
        decision,
        identity,
        finishedAt: finalizedAt,
        staleDreamCount,
        notifyDirtyParent,
        consecutiveFailures: allEntriesDropped
          ? (healthBefore?.streak ?? 0)
          : decision.outcome === "failed"
            ? (healthBefore?.streak ?? 0) + 1
            : 0,
      }),
    ))
  await updateRunLedger(ledgerPath, { finalizePhase: "settled" })
  await writeRunJsonAtomic(join(runDir, "final.json"), {
    version: 1,
    runId: current.runId,
    outcome: decision.outcome,
    finishedAt: finalizedAt,
    generation: current.startedAt,
    ...(decision.integrationSha === undefined ? {} : { integrationSha: decision.integrationSha }),
    ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    ...(decision.recoveredFromWorktree === true ? { recoveredFromWorktree: true } : {}),
  })
  maybeKillAt("before-receipt")
  await emitMemoryReceipt(
    context.identity.paths.runtime,
    runOutcomeReceipt(current, decision.outcome, decision),
    context.receipts,
    context.warn,
  )
  return {
    runId: current.runId,
    outcome: decision.outcome,
    ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    ...(decision.detail === undefined ? {} : { detail: decision.detail }),
    completion,
    ...(launch === undefined ? {} : { launch }),
    ...(park === undefined ? {} : { park }),
  }
}

// The active reservation still serializes attempts here. A stale dream defers pending
// work, so it must itself advance the normal cooldown before releasing that reservation.
async function recordDreamAttempt(runtime: string, runId: string, finishedAt: string, stale: boolean) {
  const dir = join(runtime, "dream")
  const path = join(dir, "state.json")
  const prior = await readRunJson<{ lastRunId: string; staleCount?: number; last_dream_at?: string }>(path).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error
    },
  )
  if (prior?.lastRunId === runId) return prior.staleCount
  if (!stale && !prior?.staleCount) return
  if (prior?.last_dream_at && Date.parse(prior.last_dream_at) > Date.parse(finishedAt)) return
  const count = stale ? (prior?.staleCount ?? 0) + 1 : 0
  await mkdir(dir, { recursive: true })
  await writeRunJsonAtomic(path, {
    lastRunId: runId,
    last_dream_at: stale ? finishedAt : prior?.last_dream_at,
    staleCount: count,
  })
  return count
}

// Only a settled, expired hold is visible. Remember the first run until the
// repository is writable again, including when settlement itself is retried.
async function recordHold(
  context: RunFinalizationContext,
  ledger: ReservationRunLedger,
  decision: DurableFinalizationDecision,
) {
  const held = decision.outcome === "parent_dirty" && ledger.integrationDeferredAt !== undefined
  const path = join(context.identity.paths.reflection, "dirty-parent.json")
  try {
    if (decision.outcome === "merged") await unlinkRunArtifact(path)
    if (!held) return false
    const prior = await readRunJson<{ first?: unknown }>(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error
    })
    if (typeof prior?.first === "string" && prior.first) return prior.first === ledger.runId
    await writeRunJsonAtomic(path, { first: ledger.runId })
  } catch (error) {
    context.warn?.("Could not update the dirty parent notice", { runId: ledger.runId, error: String(error) })
  }
  return held
}
