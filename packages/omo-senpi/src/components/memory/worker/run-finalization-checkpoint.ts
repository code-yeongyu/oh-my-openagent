import { join } from "node:path"
import {
  agreementDrop,
  describeDroppedEntries,
  maybeKillAt,
  pathsOutsideTarget,
  preflightReflectionDescriptions,
  redactSecretLikeMaterial,
  validateCompletion,
  type ValidatedReflectionTip,
} from "@oh-my-opencode/memory-core"
import { isSystemMarkdown } from "../status"
import { commitReflectionChildEdits, proposalChildInput } from "./child-edits-commit"
import { childFailureCause } from "./failure-detail"
import { readRunJson, updateRunLedger } from "./run-artifacts"
import type { DurableFinalizationDecision, RunFinalizationContext } from "./run-finalization-types"
import { parseReservationRunLedger, type worktreeFromLedger, type ReservationRunLedger } from "./reservation-run-ledger"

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

export async function checkpointValidation(
  context: RunFinalizationContext,
  runDir: string,
  ledger: ReservationRunLedger,
  worktree: ReturnType<typeof worktreeFromLedger>,
  finishedAt: string,
): Promise<ValidatedReflectionTip | DurableFinalizationDecision> {
  const path = join(runDir, "ledger.json")
  const validation = await validateChildEdits(context, runDir, ledger, worktree)
  if (validation.status !== "valid" && validation.status !== "no_changes") {
    const decision = { outcome: validation.status, reason: "completion_validation", detail: validation.detail }
    await checkpointDecision(path, decision)
    return decision
  }
  const dropped = validation.dropped ?? []
  const drop = dropMetadata(dropped)
  if (validation.status === "no_changes") {
    const note = dropped.length ? describeDroppedEntries(dropped) : undefined
    const budget = await validateSystemBudget(context, ledger, worktree, validation, ledger.baseSha, finishedAt)
    const detail = [note, budget.detail].filter(Boolean).join(" ") || undefined
    const decision = { outcome: "no_changes" as const, ...drop, ...budget, ...(detail ? { detail } : {}) }
    await updateRunLedger(path, {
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

  maybeKillAt("after-validate")
  if (ledger.targetDoc !== undefined && pathsOutsideTarget(validation, [ledger.targetDoc]).length > 0) {
    const decision = {
      outcome: "failed" as const,
      reason: "invalid_target",
      ...drop,
      detail:
        "Dream changed paths outside targetDoc" +
        (drop.droppedPaths?.includes(agreementDrop.path) ? ". " + agreementDrop.reason : ""),
    }
    await checkpointDecision(path, decision)
    return decision
  }
  await updateRunLedger(path, {
    finalizePhase: "validated",
    validatedTipSha: validation.tipSha,
    validatedChangedPaths: validation.changedPaths,
    validationRules: ledger.kind === "dream" ? "dream-tree-v1" : "reflection-agreements-v1",
    ...(ledger.kind === "dream" ? { droppedCount: undefined, droppedPaths: undefined, dropReason: undefined } : {}),
    ...drop,
  })
  return validation
}

export function dropMetadata(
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

export function ledgerDrop(
  ledger: ReservationRunLedger,
): Pick<DurableFinalizationDecision, "droppedCount" | "dropReason" | "droppedPaths"> {
  return {
    ...(ledger.droppedCount === undefined ? {} : { droppedCount: ledger.droppedCount }),
    ...(ledger.droppedPaths === undefined ? {} : { droppedPaths: ledger.droppedPaths }),
    ...(ledger.dropReason === undefined ? {} : { dropReason: ledger.dropReason }),
  }
}

export function validatedFromLedger(ledger: ReservationRunLedger): ValidatedReflectionTip | undefined {
  return ledger.validatedTipSha === undefined
    ? undefined
    : { tipSha: ledger.validatedTipSha, changedPaths: ledger.validatedChangedPaths ?? [] }
}

export function decisionFromLedger(ledger: ReservationRunLedger): DurableFinalizationDecision | undefined {
  if (ledger.finalizeOutcome === undefined) return undefined
  return {
    outcome: ledger.finalizeOutcome,
    ...ledgerDrop(ledger),
    ...(ledger.finalizeReason === undefined ? {} : { reason: ledger.finalizeReason }),
    ...(ledger.finalizeDetail === undefined ? {} : { detail: ledger.finalizeDetail }),
    ...(ledger.integrationSha === undefined ? {} : { integrationSha: ledger.integrationSha }),
  }
}

export async function checkpointDecision(path: string, decision: DurableFinalizationDecision): Promise<void> {
  await updateRunLedger(path, {
    finalizeOutcome: decision.outcome,
    droppedCount: decision.droppedCount,
    dropReason: decision.dropReason,
    droppedPaths: decision.droppedPaths,
    ...(decision.reason === undefined ? {} : { finalizeReason: decision.reason }),
    ...(decision.detail === undefined ? {} : { finalizeDetail: decision.detail }),
  })
}

export async function checkpointIntegrated(path: string, decision: DurableFinalizationDecision): Promise<void> {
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

export async function validateSystemBudget(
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
