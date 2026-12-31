import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import {
  cleanupReflectionWorktree,
  createLockRecord,
  describeDroppedEntries,
  integrateValidatedReflection,
  maybeKillAt,
  LockContentionError,
  memoryWriterLockPath,
  pathsOutsideTarget,
  probeLegacyAutoRunReceipt,
  probeReflectionIntegration,
  preflightReflectionDescriptions,
  publicationPending,
  readDroppedTrailers,
  resolveCommonGitDir,
  redactSecretLikeMaterial,
  validateCompletion,
  withLock,
  type CompletionValidation,
  type ReflectionOutcome,
  type ValidatedReflectionTip,
} from "@oh-my-opencode/memory-core"

import { isSystemMarkdown } from "../status"
import { commitReflectionChildEdits, dreamChildInput } from "./child-edits-commit"
import { automaticDreamDisabled, checkDisabledDream } from "./run-disabled-dream"
import { childFailureCause } from "./failure-detail"
import { readRunJson, readRunTextTail, updateRunLedger, type RunOutcome } from "./run-artifacts"
import { holdIntegration, type IntegrationHold } from "./run-integration-hold"
import type { DurableFinalizationDecision, RunFinalizationContext } from "./run-finalization-types"
import { parseReservationRunLedger, worktreeFromLedger, type ReservationRunLedger } from "./reservation-run-ledger"

/** Recovery and normal completion must screen the same proposal, including pre-commit repairs. */
export async function validateChildEdits(
  context: RunFinalizationContext,
  runDir: string,
  ledger: ReservationRunLedger,
  worktree: ReturnType<typeof worktreeFromLedger>,
) {
  if (ledger.kind === "dream") {
    const latest = parseReservationRunLedger(await readRunJson<unknown>(join(runDir, "ledger.json")))
    if (latest.runId !== ledger.runId || latest.baseSha !== ledger.baseSha) throw new Error("Dream launch changed")
    const proposalTipSha = latest.proposalTipSha
    const child = await dreamChildInput(worktree, runDir, context.identity.id, proposalTipSha !== undefined)
    if ("status" in child) return child
    return validateCompletion(worktree, ledger.baseSha, worktree.exec, {
      kind: "dream",
      child,
      proposalTipSha,
      restoredPaths: [...(latest.emptiedPaths ?? []), ...(!latest.validationRules ? (latest.droppedPaths ?? []) : [])],
      onDreamProposal: async (proposalTipSha) => {
        await updateRunLedger(join(runDir, "ledger.json"), { proposalTipSha })
        worktree.afterPublicationWrite?.()
      },
    })
  }
  const committed = await commitReflectionChildEdits(worktree, {
    runDir,
    agentId: context.identity.id,
    kind: "reflection",
    targetDoc: ledger.targetDoc,
  })
  if (committed.status === "failed") return committed
  await preflightReflectionDescriptions(worktree, ledger.baseSha, worktree.exec, context.warn)
  return validateCompletion(worktree, ledger.baseSha, worktree.exec, { kind: "reflection" })
}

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
  // A legacy receipt or a checkpoint can settle the run before the integration probe.
  const repo = context.identity.paths.repo
  if (publicationPending(repo)) {
    await writerLock(context, async () => {
      // The default memory lock already resumes the save. An injected lock only serializes.
      if (context.withWriterLock) await (await import("#omo-memory-commands-runtime")).resumeRepository(repo)
      if (publicationPending(repo)) throw new LockContentionError(join(resolveCommonGitDir(repo), "index.lock"), null)
    })
  }
  const finish = async (decision: DurableFinalizationDecision) => {
    await checkpointDecision(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  const succeeded = !child.timedOut && child.childExit.code === 0 && child.childExit.signal === null
  if (!succeeded) {
    const detail = (await readRunTextTail(join(runDir, "child-stderr.log"), 64 * 1024)).trim() || undefined
    const decision: DurableFinalizationDecision = {
      outcome: child.timedOut ? "timed_out" : "failed",
      reason: child.timedOut ? "deadline_exceeded" : "child_exit",
      ...(detail === undefined ? {} : { detail }),
    }
    return finish(decision)
  }
  const checkpointed = decisionFromLedger(ledger)
  if (checkpointed !== undefined) {
    await cleanupAndRecord(context, ledger, runDir)
    return checkpointed
  }

  const worktree = worktreeFromLedger(context.identity, ledger)
  let validated = validatedFromLedger(ledger)
  const finishProbe = async (published: Awaited<ReturnType<typeof checkDisabledDream>>) => {
    if (published.status !== "integrated") {
      const stale = await finish({ outcome: "no_changes", reason: "stale_dream" })
      context.automaticDream?.logDisabled(ledger.runId)
      return stale
    }
    const budget = validated
      ? await validateSystemBudget(
          context,
          ledger,
          worktree,
          validated,
          published.evidence === "receipt" ? published.integrationSha : undefined,
          child.finishedAt,
        )
      : {}
    const decision = {
      outcome: "merged" as const,
      integrationSha: published.integrationSha,
      ...ledgerDrop(ledger),
      ...budget,
    }
    await checkpointIntegrated(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  if (automaticDreamDisabled(context, ledger))
    return finishProbe(await writerLock(context, () => checkDisabledDream(worktree, ledger)))
  // A previous tip can prove that a publication already happened. It cannot
  // authorize one. Always recompute unlanded dreams with the current rules.
  let alreadyPublished = false
  if (ledger.kind === "dream" && validated) {
    const { healStrandedMerge } = await import("#omo-memory-commands-runtime")
    const request = { runId: ledger.runId, validated }
    const blocked = await healStrandedMerge(worktree, request, undefined, (op) => writerLock(context, op))
    if (blocked && "outcome" in blocked) {
      const held = await holdIntegration(context, runDir, ledger, blocked.detail)
      if (held) return held
      return finish(blocked)
    }
    const landed =
      validated.tipSha !== ledger.baseSha &&
      (await probeReflectionIntegration(worktree, {
        mode: "auto",
        withWriterLock: (op) => writerLock(context, op),
        runId: ledger.runId,
        validatedTipSha: validated.tipSha,
      }))
    if (!landed || landed.status !== "integrated") validated = undefined
    else alreadyPublished = true
  }
  if (validated === undefined && existsSync(worktree.dir)) {
    const validation = await validateChildEdits(context, runDir, ledger, worktree)
    if (validation.status === "valid") {
      maybeKillAt("after-validate")
      if (ledger.targetDoc !== undefined && pathsOutsideTarget(validation, [ledger.targetDoc]).length > 0) {
        const decision = {
          outcome: "failed" as const,
          reason: "invalid_target",
          detail: "Dream changed paths outside targetDoc",
        }
        return finish(decision)
      }
      validated = validation
      await updateRunLedger(ledgerPath, {
        finalizePhase: "validated",
        validatedTipSha: validated.tipSha,
        validatedChangedPaths: validated.changedPaths,
        ...(ledger.kind === "dream"
          ? {
              validationRules: "dream-tree-v1",
              droppedCount: undefined,
              droppedPaths: undefined,
              dropReason: undefined,
            }
          : {}),
        ...dropMetadata(validation.dropped ?? []),
      })
    } else if (validation.status === "no_changes") {
      const decision = await checkpointNoChanges(context, ledgerPath, ledger, worktree, validation, child.finishedAt)
      await cleanupAndRecord(context, ledger, runDir)
      return decision
    } else {
      const decision = {
        outcome: validation.status as Extract<ReflectionOutcome, "dirty_uncommitted" | "failed">,
        reason: "completion_validation",
        detail: validation.detail,
      }
      return finish(decision)
    }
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
    return finish(decision)
  }

  if (validated.tipSha === ledger.baseSha) {
    const decision = {
      outcome: "no_changes" as const,
      ...(await validateSystemBudget(context, ledger, worktree, validated, ledger.baseSha, child.finishedAt)),
    }
    return finish(decision)
  }
  const mode = ledger.mergePolicy === "auto" ? "auto" : "integration"
  const probe = await probeReflectionIntegration(worktree, {
    withWriterLock: (op) => writerLock(context, op),
    mode,
    runId: ledger.runId,
    validatedTipSha: validated.tipSha,
  })
  if (probe.status === "integrated") return finishProbe(probe)
  if (alreadyPublished) throw new Error("Parent changed during dream recovery")
  if (!existsSync(worktree.dir)) {
    const decision = { outcome: "failed" as const, reason: "missing_worktree" }
    await checkpointDecision(ledgerPath, decision)
    return decision
  }
  // Keep the existing diagnostic detail for a partial drop, including for older validated checkpoints.
  const dropped = await readDroppedTrailers(worktree.exec, worktree.dir, ledger.baseSha, validated.tipSha)
  const droppedNote = dropped.length > 0 ? describeDroppedEntries(dropped) : undefined
  const tip = validated
  const integrated = await writerLock(context, async () => {
    if (automaticDreamDisabled(context, ledger)) return { disabled: await checkDisabledDream(worktree, ledger) }
    return integrateValidatedReflection(worktree, {
      mode,
      runId: ledger.runId,
      summary: `${ledger.trigger} ${ledger.runId}`,
      validated: tip,
      withWriterLock: (operation) => operation(),
    })
  })
  if ("disabled" in integrated) return finishProbe(integrated.disabled)
  maybeKillAt("after-merge")
  if (integrated.reason === "stale_dream") {
    const decision = { outcome: "no_changes" as const, reason: integrated.reason }
    return finish(decision)
  }
  if (integrated.outcome === "parent_dirty") {
    const held = await holdIntegration(context, runDir, ledger, integrated.detail)
    if (held !== undefined) return held
  }
  const budget =
    integrated.outcome === "merged"
      ? await validateSystemBudget(context, ledger, worktree, validated, integrated.integrationSha, child.finishedAt)
      : {}
  const decision: DurableFinalizationDecision = {
    outcome: integrated.outcome,
    reason: integrated.reason,
    ...dropMetadata(dropped),
    ...ledgerDrop(ledger),
    ...(integrated.detail === undefined && droppedNote === undefined
      ? {}
      : { detail: [integrated.detail, droppedNote].filter(Boolean).join("; ") }),
    ...(integrated.integrationSha === undefined ? {} : { integrationSha: integrated.integrationSha }),
    ...budget,
  }
  if (decision.outcome === "merged") await checkpointIntegrated(ledgerPath, decision)
  else await checkpointDecision(ledgerPath, decision)
  await cleanupAndRecord(context, ledger, runDir)
  return decision
}

// Screening a reflection can put its branch back at the base. Save the refusal
// while the validator still knows which entries it removed.
export async function checkpointNoChanges(
  context: RunFinalizationContext,
  ledgerPath: string,
  ledger: ReservationRunLedger,
  worktree: ReturnType<typeof worktreeFromLedger>,
  validation: Extract<CompletionValidation, { status: "no_changes" }>,
  finishedAt: string,
) {
  const drop = dropMetadata(validation.dropped ?? [])
  const note = validation.dropped?.length ? describeDroppedEntries(validation.dropped) : undefined
  const budget = await validateSystemBudget(context, ledger, worktree, validation, ledger.baseSha, finishedAt)
  const detail = [note, budget.detail].filter(Boolean).join("; ") || undefined
  const decision = {
    outcome: "no_changes" as const,
    ...drop,
    ...(budget.reason === undefined ? {} : { reason: budget.reason }),
    ...(detail === undefined ? {} : { detail }),
  }
  await updateRunLedger(ledgerPath, {
    finalizePhase: "validated",
    validatedTipSha: validation.tipSha,
    validatedChangedPaths: [],
    finalizeOutcome: decision.outcome,
    ...drop,
    ...(budget.reason === undefined ? {} : { finalizeReason: budget.reason }),
    ...(detail === undefined ? {} : { finalizeDetail: detail }),
  })
  return decision
}

function dropMetadata(
  entries: readonly { readonly path: string; readonly reason: string }[],
): Pick<DurableFinalizationDecision, "droppedCount" | "dropReason" | "droppedPaths"> {
  if (entries.length === 0) return {}
  const causes = entries.map((entry) => childFailureCause(entry.reason))
  const frontmatter = causes.some((cause) => cause?.startsWith("invalid frontmatter:"))
  const secret = causes.some((cause) => cause?.startsWith("secret_like_content:"))
  return {
    droppedCount: entries.length,
    droppedPaths: entries.slice(0, 3).map(({ path }) => redactSecretLikeMaterial(path)),
    dropReason:
      frontmatter && secret ? "mixed" : frontmatter ? "frontmatter" : secret ? "secret_like_content" : "validation",
  }
}

function ledgerDrop(
  ledger: ReservationRunLedger,
): Pick<DurableFinalizationDecision, "droppedCount" | "dropReason" | "droppedPaths"> {
  return {
    ...(ledger.droppedCount === undefined ? {} : { droppedCount: ledger.droppedCount }),
    ...(ledger.droppedPaths === undefined ? {} : { droppedPaths: ledger.droppedPaths }),
    ...(ledger.dropReason === undefined ? {} : { dropReason: ledger.dropReason }),
  }
}

function validatedFromLedger(ledger: ReservationRunLedger): ValidatedReflectionTip | undefined {
  return ledger.validatedTipSha === undefined
    ? undefined
    : { tipSha: ledger.validatedTipSha, changedPaths: ledger.validatedChangedPaths ?? [] }
}

function decisionFromLedger(ledger: ReservationRunLedger): DurableFinalizationDecision | undefined {
  if (ledger.finalizeOutcome === undefined) return undefined
  return {
    outcome: ledger.finalizeOutcome,
    ...ledgerDrop(ledger),
    ...(ledger.finalizeReason === undefined ? {} : { reason: ledger.finalizeReason }),
    ...(ledger.finalizeDetail === undefined ? {} : { detail: ledger.finalizeDetail }),
    ...(ledger.integrationSha === undefined ? {} : { integrationSha: ledger.integrationSha }),
  }
}

async function checkpointDecision(path: string, decision: DurableFinalizationDecision): Promise<void> {
  await updateRunLedger(path, {
    finalizeOutcome: decision.outcome,
    droppedCount: decision.droppedCount,
    dropReason: decision.dropReason,
    droppedPaths: decision.droppedPaths,
    ...(decision.reason === undefined ? {} : { finalizeReason: decision.reason }),
    ...(decision.detail === undefined ? {} : { finalizeDetail: decision.detail }),
  })
}

async function checkpointIntegrated(path: string, decision: DurableFinalizationDecision): Promise<void> {
  await updateRunLedger(path, {
    finalizePhase: "integrated",
    finalizeOutcome: decision.outcome,
    droppedCount: decision.droppedCount,
    dropReason: decision.dropReason,
    droppedPaths: decision.droppedPaths,
    ...(decision.reason === undefined ? {} : { finalizeReason: decision.reason }),
    ...(decision.detail === undefined ? {} : { finalizeDetail: decision.detail }),
    integrationSha: decision.integrationSha,
  })
}

async function validateSystemBudget(
  context: RunFinalizationContext,
  ledger: ReservationRunLedger,
  worktree: ReturnType<typeof worktreeFromLedger>,
  validated: ValidatedReflectionTip,
  revision: string | undefined,
  finishedAt: string,
): Promise<Pick<DurableFinalizationDecision, "reason" | "detail">> {
  if (ledger.systemTokenTarget === undefined) return {}
  if (ledger.kind !== "dream" && !validated.changedPaths.some(isSystemMarkdown)) return {}
  let runtime: typeof import("../commands/runtime")
  try {
    runtime = await import("#omo-memory-commands-runtime")
    if (!runtime.validateSystemBudget) throw new Error("Missing system budget validation")
  } catch (error) {
    console.warn("Could not load system budget validation", error)
    return {}
  }
  return runtime.validateSystemBudget(context, ledger, worktree, validated, revision, finishedAt)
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
