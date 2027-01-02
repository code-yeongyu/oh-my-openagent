import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import {
  agreementDrop,
  describeDroppedEntries,
  integrateValidatedReflection,
  maybeKillAt,
  LockContentionError,
  pathsOutsideTarget,
  probeLegacyAutoRunReceipt,
  probeReflectionIntegration,
  preflightReflectionDescriptions,
  publicationPending,
  readDroppedTrailers,
  rememberObjectReads,
  resolveCommonGitDir,
  redactSecretLikeMaterial,
  validateCompletion,
  type CompletionValidation,
  type PublicationVeto,
  type ReflectionOutcome,
  type ValidatedReflectionTip,
} from "@oh-my-opencode/memory-core"

import { healStrandedMerge, resumeRepository } from "@oh-my-opencode/memory-core/completion-links"
import { validateSystemBudget } from "./system-budget"
import { cleanupAndRecord } from "./run-finalization-settlement"
import { commitReflectionChildEdits, proposalChildInput } from "./child-edits-commit"
import { checkDisabledRun, disabledReason } from "./run-disabled"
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
  const path = join(runDir, "ledger.json")
  const latest = parseReservationRunLedger(await readRunJson<unknown>(path))
  if (latest.runId !== ledger.runId || latest.baseSha !== ledger.baseSha) throw new Error("Run launch changed")
  const { proposalTipSha, kind } = latest
  const child = await proposalChildInput(worktree, runDir, context.identity.id, proposalTipSha !== undefined)
  if ("status" in child) return child
  const dropped = latest.droppedPaths ?? []
  let messageTip = proposalTipSha
  const validation = await validateCompletion(worktree, ledger.baseSha, worktree.exec, {
    kind,
    child,
    proposalTipSha,
    restoredPaths: [
      ...(latest.emptiedPaths ?? []),
      ...dropped.filter((p) => p === agreementDrop.path || (kind === "dream" && !latest.validationRules)),
    ],
    onProposal: async (proposalTipSha) => {
      messageTip = proposalTipSha
      await updateRunLedger(path, { proposalTipSha })
      worktree.afterPublicationWrite?.()
    },
    onAgreementRefusal: async (proposalTipSha) => {
      messageTip = undefined
      await updateRunLedger(path, { proposalTipSha, droppedPaths: [agreementDrop.path] })
      worktree.afterPublicationWrite?.()
    },
    prepareReflection: async () => {
      const committed = await commitReflectionChildEdits(worktree, {
        runDir,
        agentId: context.identity.id,
        kind,
        targetDoc: ledger.targetDoc,
      })
      if (committed.status === "failed") return committed
      await preflightReflectionDescriptions(worktree, ledger.baseSha, worktree.exec, context.warn)
      return undefined
    },
  })
  return validation.status === "valid" && messageTip ? { ...validation, messageTip } : validation
}

export async function resolveFinalizationDecision(
  context: RunFinalizationContext & Required<Pick<RunFinalizationContext, "withWriterLock">>,
  runDir: string,
  inputLedger: ReservationRunLedger,
  child: RunOutcome,
  retries = 2,
): Promise<DurableFinalizationDecision | IntegrationHold | undefined> {
  const ledgerPath = join(runDir, "ledger.json")
  let ledger = parseReservationRunLedger(await readRunJson<unknown>(ledgerPath))
  if (ledger.runId !== inputLedger.runId || child.runId !== ledger.runId) {
    throw new Error("Finalization run id changed")
  }
  // A legacy receipt or a checkpoint can settle the run before the integration probe.
  const repo = context.identity.paths.repo
  if (publicationPending(repo)) {
    await context.withWriterLock(async () => {
      // The default memory lock already resumes the save. An injected lock only serializes.
      if (publicationPending(repo)) await resumeRepository(repo)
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

  const recorded = worktreeFromLedger(context.identity, ledger)
  const worktree = { ...recorded, exec: rememberObjectReads(recorded.exec) }
  const previous = ledger
  let validated = validatedFromLedger(ledger)
  const finishProbe = async (published: Awaited<ReturnType<typeof checkDisabledRun>>) => {
    if (published.status !== "integrated") {
      const stale = await finish({ outcome: "no_changes", reason: disabledReason(ledger.trigger) })
      context.automaticRun?.logDisabled(ledger.runId, ledger.trigger)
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
      ...(ledger.droppedPaths?.includes(agreementDrop.path)
        ? { detail: [agreementDrop.reason, budget.detail].filter(Boolean).join(" ") }
        : {}),
    }
    await checkpointIntegrated(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  const publicationVeto: PublicationVeto = () => {
    const stopped = context.automaticRun?.disabled(ledger)
    if (stopped === "hold") return "publication_held"
    if (stopped) return "publication_cancelled"
  }
  const probeDisabled = async () => {
    // Revalidation may have replaced a tip that another writer just landed.
    const probe = await checkDisabledRun(worktree, ledger)
    if (
      probe.status === "integrated" ||
      !previous.validatedTipSha ||
      previous.validatedTipSha === ledger.validatedTipSha
    )
      return probe
    return checkDisabledRun(worktree, previous)
  }
  const finishStopped = async (stop: ReturnType<PublicationVeto>) => {
    if (stop === "publication_cancelled") return finishProbe(await context.withWriterLock(probeDisabled))
  }
  const disabled = publicationVeto()
  if (disabled === "publication_held") return
  // An older merge may still own staged changes. Keep its evidence even when dreams are off.
  if (ledger.kind === "dream" && (validated || disabled)) {
    const request = { runId: ledger.runId, validated }
    const blocked = await healStrandedMerge(worktree, request, undefined, context.withWriterLock)
    if (blocked && "outcome" in blocked && (!disabled || blocked.reason === "legacy_merge")) {
      const held = await holdIntegration(context, runDir, ledger, blocked.detail)
      if (held) return held
      return finish(blocked)
    }
  }
  if (disabled) return finishStopped(disabled)
  // A checkpoint can prove a publication, never authorize one. Recheck unpublished proposals against the current log.
  let alreadyPublished = false
  if (validated && (ledger.kind === "dream" || validated.tipSha !== ledger.baseSha)) {
    const landed =
      validated.tipSha !== ledger.baseSha &&
      (await probeReflectionIntegration(worktree, {
        mode: "auto",
        withWriterLock: context.withWriterLock,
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
          ...(await dropMetadata(validation.dropped ?? [], worktree)),
          detail:
            "Dream changed paths outside targetDoc" +
            (validation.dropped?.some(({ path }) => path === agreementDrop.path) ? ". " + agreementDrop.reason : ""),
        }
        return finish(decision)
      }
      validated = validation
      await updateRunLedger(ledgerPath, {
        finalizePhase: "validated",
        validatedTipSha: validated.tipSha,
        validatedChangedPaths: validated.changedPaths,
        validationRules: ledger.kind === "dream" ? "dream-tree-v1" : "reflection-agreements-v1",
        ...(ledger.kind === "dream"
          ? {
              droppedCount: undefined,
              droppedPaths: undefined,
              dropReason: undefined,
            }
          : {}),
        ...(await dropMetadata(validation.dropped ?? [], worktree)),
      })
    } else if (validation.status === "no_changes") {
      const stopped = publicationVeto()
      if (stopped) return finishStopped(stopped)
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
    withWriterLock: context.withWriterLock,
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
  if (ledger.droppedPaths?.includes(agreementDrop.path) && !dropped.some(({ path }) => path === agreementDrop.path))
    dropped.unshift(agreementDrop)
  const droppedNote = dropped.length > 0 ? describeDroppedEntries(dropped) : undefined
  const tip = validated
  const integrated = await context.withWriterLock(async () => {
    const stopped = publicationVeto()
    const result = stopped
      ? { outcome: "no_changes" as const, reason: stopped }
      : await integrateValidatedReflection(worktree, {
          publicationVeto,
          mode,
          runId: ledger.runId,
          summary: `${ledger.trigger} ${ledger.runId}`,
          validated: tip,
          withWriterLock: (operation) => operation(),
        })
    if (result.reason === "publication_held") return
    if (result.reason === "publication_cancelled") return { disabled: await probeDisabled() }
    return result
  })
  if (!integrated) return
  if ("disabled" in integrated) return finishProbe(integrated.disabled)
  if (integrated.reason === "agreement_log_changed" && retries > 0)
    return resolveFinalizationDecision(context, runDir, ledger, child, retries - 1)
  maybeKillAt("after-merge")
  if (integrated.reason === "outdated_dream") {
    const decision = {
      outcome: "no_changes" as const,
      reason: integrated.reason,
      ...(ledger.droppedPaths?.includes(agreementDrop.path)
        ? { detail: agreementDrop.reason, ...ledgerDrop(ledger) }
        : {}),
    }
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
  const detail = [...new Set([integrated.detail, droppedNote, budget.detail])].filter(Boolean).join(" ")
  const decision: DurableFinalizationDecision = {
    outcome: integrated.outcome,
    reason: integrated.reason,
    ...(await dropMetadata(dropped, worktree)),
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
  const drop = await dropMetadata(validation.dropped ?? [], worktree)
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

async function dropMetadata(
  entries: readonly { readonly path: string; readonly reason: string }[],
  worktree: ReturnType<typeof worktreeFromLedger>,
): Promise<Pick<DurableFinalizationDecision, "droppedCount" | "dropReason" | "droppedPaths">> {
  if (entries.length === 0) return {}
  const causes = entries.map((entry) => childFailureCause(entry.reason))
  const frontmatter = causes.some((cause) => cause?.startsWith("invalid frontmatter:"))
  const secret = causes.some((cause) => cause?.startsWith("secret_like_content:"))
  const lostText = causes.some((cause) => cause?.startsWith("the dream would lose"))
  const other = lostText ? "lost_text" : frontmatter ? "frontmatter" : "validation"
  const dropReason = secret ? (frontmatter ? "mixed" : "secret_like_content") : other
  // The child still holds its proposal. Only paths present at launch are notes put back.
  let paths = entries
  let count = entries.length
  if (dropReason === "lost_text") {
    const result = await worktree.exec.run(["ls-tree", "-r", "--name-only", "-z", worktree.baseSha], {
      cwd: worktree.dir,
      timeoutMs: 30_000,
    })
    if (result.code !== 0) throw new Error(result.stderr)
    const original = new Set(result.stdout.split("\0"))
    original.add(agreementDrop.path)
    const restored = entries.filter(({ path }) => original.has(path))
    count = restored.length
    paths = [...restored, ...entries.filter(({ path }) => !original.has(path))]
  }
  return {
    droppedCount: count,
    droppedPaths: paths.slice(0, 3).map(({ path }) => redactSecretLikeMaterial(path)),
    dropReason,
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
