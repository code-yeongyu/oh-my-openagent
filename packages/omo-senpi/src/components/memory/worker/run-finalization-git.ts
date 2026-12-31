import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import {
  agreementDrop,
  cleanupReflectionWorktree,
  createLockRecord,
  describeDroppedEntries,
  integrateValidatedReflection,
  maybeKillAt,
  memoryWriterLockPath,
  probeLegacyAutoRunReceipt,
  probeReflectionIntegration,
  readDroppedTrailers,
  withLock,
} from "@oh-my-opencode/memory-core"

import { readRunJson, readRunTextTail, updateRunLedger, type RunOutcome } from "./run-artifacts"
import { holdIntegration, type IntegrationHold } from "./run-integration-hold"
import type { DurableFinalizationDecision, RunFinalizationContext } from "./run-finalization-types"
import { parseReservationRunLedger, worktreeFromLedger, type ReservationRunLedger } from "./reservation-run-ledger"

import {
  checkpointValidation,
  dropMetadata,
  ledgerDrop,
  validatedFromLedger,
  decisionFromLedger,
  checkpointDecision,
  checkpointIntegrated,
  validateSystemBudget,
} from "./run-finalization-checkpoint"
export { validateChildEdits } from "./run-finalization-checkpoint"

export async function resolveFinalizationDecision(
  context: RunFinalizationContext,
  runDir: string,
  inputLedger: ReservationRunLedger,
  child: RunOutcome,
): Promise<DurableFinalizationDecision | IntegrationHold> {
  const ledgerPath = join(runDir, "ledger.json")
  let ledger = parseReservationRunLedger(await readRunJson<unknown>(ledgerPath))
  if (ledger.runId !== inputLedger.runId || child.runId !== ledger.runId) {
    throw new Error("Finalization run id changed")
  }
  const succeeded = !child.timedOut && child.childExit.code === 0 && child.childExit.signal === null
  if (!succeeded) {
    const detail = (await readRunTextTail(join(runDir, "child-stderr.log"), 64 * 1024)).trim() || undefined
    const decision: DurableFinalizationDecision = {
      outcome: child.timedOut ? "timed_out" : "failed",
      reason: child.timedOut ? "deadline_exceeded" : "child_exit",
      ...(detail === undefined ? {} : { detail }),
    }
    await checkpointDecision(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  const checkpointed = decisionFromLedger(ledger)
  if (checkpointed !== undefined) {
    await cleanupAndRecord(context, ledger, runDir)
    return checkpointed
  }

  const worktree = worktreeFromLedger(context.identity, ledger)
  let validated = validatedFromLedger(ledger)
  // A previous tip can prove that a publication already happened. It cannot
  // authorize one. Recheck dreams and older reflections that touched the rules.
  let alreadyPublished = false
  if (
    validated &&
    (ledger.kind === "dream" ||
      (ledger.validationRules !== "reflection-agreements-v1" && validated.tipSha !== ledger.baseSha))
  ) {
    const landed =
      validated.tipSha !== ledger.baseSha &&
      (await probeReflectionIntegration(worktree, {
        mode: "auto",
        withWriterLock: (op) => writerLock(context, op),
        runId: ledger.runId,
        validatedTipSha: validated.tipSha,
      }))
    if (landed && landed.status === "integrated") alreadyPublished = true
    else if (ledger.kind === "dream") validated = undefined
    else {
      const { reflectionAgreementEdits } = await import("#omo-memory-commands-runtime")
      const edits = await reflectionAgreementEdits(worktree.exec, worktree.parent.dir, ledger.baseSha, validated.tipSha)
      if (edits.size) validated = undefined
    }
  }
  if (validated === undefined && existsSync(worktree.dir)) {
    const checked = await checkpointValidation(context, runDir, ledger, worktree, child.finishedAt)
    if ("outcome" in checked) {
      await cleanupAndRecord(context, ledger, runDir)
      return checked
    }
    validated = checked
    ledger = parseReservationRunLedger(await readRunJson<unknown>(ledgerPath))
  }

  if (validated === undefined) {
    if (ledger.mergePolicy === "auto") {
      const legacy = await probeLegacyAutoRunReceipt(worktree, ledger.runId)
      if (legacy.status === "integrated") {
        const decision = { outcome: "merged" as const, integrationSha: legacy.integrationSha }
        await checkpointIntegrated(ledgerPath, decision)
        await cleanupAndRecord(context, ledger, runDir)
        return decision
      }
    }
    const decision = { outcome: "failed" as const, reason: "missing_validated_tip" }
    await checkpointDecision(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }

  if (validated.tipSha === ledger.baseSha) {
    const decision = {
      outcome: "no_changes" as const,
      ...(await validateSystemBudget(context, ledger, worktree, validated, ledger.baseSha, child.finishedAt)),
    }
    await checkpointDecision(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  const mode = ledger.mergePolicy === "auto" ? "auto" : "integration"
  const probe = await probeReflectionIntegration(worktree, {
    withWriterLock: (op) => writerLock(context, op),
    mode,
    runId: ledger.runId,
    validatedTipSha: validated.tipSha,
  })
  if (probe.status === "integrated") {
    const budget = await validateSystemBudget(
      context,
      ledger,
      worktree,
      validated,
      probe.evidence === "receipt" ? probe.integrationSha : undefined,
      child.finishedAt,
    )
    const decision = {
      outcome: "merged" as const,
      integrationSha: probe.integrationSha,
      ...ledgerDrop(ledger),
      ...budget,
      ...(ledger.droppedPaths?.includes(agreementDrop.path)
        ? { detail: [agreementDrop.reason, budget.detail].filter(Boolean).join(" ") }
        : {}),
    }
    await checkpointIntegrated(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  if (alreadyPublished) throw new Error("Parent changed during run recovery")
  if (!existsSync(worktree.dir)) {
    const decision = { outcome: "failed" as const, reason: "missing_worktree" }
    await checkpointDecision(ledgerPath, decision)
    return decision
  }
  // Keep the existing diagnostic detail for a partial drop, including for older validated checkpoints.
  const dropped = await readDroppedTrailers(worktree.exec, worktree.dir, ledger.baseSha, validated.tipSha)
  if (ledger.droppedPaths?.includes(agreementDrop.path) && !dropped.some(({ path }) => path === agreementDrop.path))
    dropped.unshift(agreementDrop)
  const droppedNote = dropped.length > 0 ? describeDroppedEntries(dropped) : undefined
  const integrated = await integrateValidatedReflection(worktree, {
    mode,
    runId: ledger.runId,
    summary: `${ledger.trigger} ${ledger.runId}`,
    validated,
    withWriterLock: (operation) => writerLock(context, operation),
  })
  maybeKillAt("after-merge")
  if (integrated.reason === "stale_dream") {
    const decision = {
      outcome: "no_changes" as const,
      reason: integrated.reason,
      ...(ledger.droppedPaths?.includes(agreementDrop.path)
        ? { detail: agreementDrop.reason, ...ledgerDrop(ledger) }
        : {}),
    }
    await checkpointDecision(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  if (integrated.outcome === "parent_dirty") {
    const held = await holdIntegration(context, runDir, ledger, integrated.detail)
    if (held !== undefined) return held
  }
  const budget =
    integrated.outcome === "merged"
      ? await validateSystemBudget(context, ledger, worktree, validated, integrated.integrationSha, child.finishedAt)
      : {}
  const detail = [integrated.detail, droppedNote, budget.detail].filter(Boolean).join(" ")
  const decision: DurableFinalizationDecision = {
    outcome: integrated.outcome,
    ...dropMetadata(dropped),
    ...ledgerDrop(ledger),
    ...(integrated.integrationSha === undefined ? {} : { integrationSha: integrated.integrationSha }),
    ...budget,
    ...(detail ? { detail } : {}),
  }
  if (decision.outcome === "merged") await checkpointIntegrated(ledgerPath, decision)
  else await checkpointDecision(ledgerPath, decision)
  await cleanupAndRecord(context, ledger, runDir)
  return decision
}

/**
 * Cleanup is bookkeeping that runs after the decision is durable. A leftover worktree or branch
 * used to throw here, which left an already-merged run unsettled until a later reconciliation and
 * re-reflected the same content. The run now settles on its real outcome, the ledger records the
 * leftover, and the reflection orphan sweep reclaims it.
 */
export async function cleanupAndRecord(
  context: RunFinalizationContext,
  ledger: ReservationRunLedger,
  runDir: string,
): Promise<void> {
  const cleanup = await cleanupReflectionWorktree(worktreeFromLedger(context.identity, ledger))
  if (cleanup.worktreeRemoved && cleanup.branchRemoved) return
  await updateRunLedger(join(runDir, "ledger.json"), { cleanupIncomplete: true })
}

async function writerLock<T>(context: RunFinalizationContext, operation: () => Promise<T>): Promise<T> {
  if (context.withWriterLock !== undefined) return await context.withWriterLock(operation)
  const record = await createLockRecord("memory-write")
  return await withLock(memoryWriterLockPath(context.identity.paths.locks), record, operation, {
    waitTimeoutMs: 5_000,
  })
}
