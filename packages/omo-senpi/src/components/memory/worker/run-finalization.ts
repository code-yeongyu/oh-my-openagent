import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import { createLockRecord, memoryWriterLockPath, withLock } from "@oh-my-opencode/memory-core"

import { loadMemoryCommandsRuntime } from "../commands/runtime-loader"
import { emitMemoryReceipt, runReceipt } from "../receipts-port"
import {
  CHILD_EXIT_FILENAME,
  readRunJson,
  readRunTextTail,
  runOutcomeMatchesLedger,
  unlinkRunArtifact,
  updateRunLedger,
  writeRunJsonAtomic,
  type RunChildExit,
  type RunOutcome,
} from "./run-artifacts"
import { REFLECTION_HOST_STOPPING } from "./launcher-identity"
import { withRunFinalizationClaim, type ClaimedRunResult } from "./run-finalization-claim"
import { cleanupAndRecord, settleReservationRun } from "./run-finalization-settlement"
import { heldRunResult } from "./run-integration-hold"
import { withRunTerminalGate } from "./run-terminal-gate"
import { checkRunAbandonmentPrecedence } from "./run-terminal-precedence"
import type {
  DurableFinalizationDecision,
  ReservationRunResult,
  RunFinalizationContext,
} from "./run-finalization-types"
import { parseReservationRunLedger, worktreeFromLedger, type ReservationRunLedger } from "./reservation-run-ledger"

export type { ReservationRunResult, ReservationStatePort, RunFinalizationContext } from "./run-finalization-types"

export async function finalizeRecordedOutcome(
  context: RunFinalizationContext,
  runDir: string,
  ledger: ReservationRunLedger,
  options: { readonly recovered?: boolean } = {},
): Promise<ReservationRunResult | undefined> {
  const claimed = await withRunFinalizationClaim(context.identity, runDir, ledger.runId, async () => {
    // A run a dirty parent held open is retried by design (#15414); it was never lost, so it is not "recovered".
    if (options.recovered === true && ledger.integrationDeferredAt === undefined) await emitRecovered(context, ledger)
    return finalizeClaimedOutcome(context, runDir, ledger.runId)
  })
  return claimedValue(claimed)
}

/**
 * Recover only this attempt's clean exit before the deadline. A validated tip can
 * land, and a refusal can settle even when it left no tip. An empty worktree
 * without a refusal still gives no evidence of completed work.
 */
export async function recoverUnpublishedWorktreeTip(
  context: RunFinalizationContext,
  runDir: string,
  ledger: ReservationRunLedger,
): Promise<boolean | "hold"> {
  if (existsSync(join(runDir, "outcome.json"))) return false
  const exit = await readCleanChildExit(runDir, ledger)
  if (exit === undefined) return false
  const worktree = worktreeFromLedger(context.identity, ledger)
  if (!existsSync(worktree.dir)) return false
  const refused = ledger.finalizeOutcome === "no_changes" && (ledger.droppedCount ?? 0) > 0
  // A disabled automatic run goes straight to the landed-or-stale decision.
  const disabled = context.automaticDream?.disabled(ledger)
  if (disabled === "hold") return "hold"
  if (!refused && !disabled) {
    const runtime = await loadRunRuntime(context)
    if (!runtime) return "hold"
    const validation = await runtime.validateChildEdits(context, runDir, ledger, worktree)
    if (validation.status === "no_changes") {
      if (!validation.dropped?.length) return false
      // Only reflection validation can erase the proposal. Dreams keep it for the publication veto.
      if (ledger.kind === "reflection") {
        await runtime.checkpointNoChanges(
          context,
          join(runDir, "ledger.json"),
          ledger,
          worktree,
          validation,
          exit.finishedAt,
        )
      }
    } else if (validation.status !== "valid") return false
  }
  const outcome: RunOutcome = {
    version: 1,
    runId: ledger.runId,
    ...(ledger.attempt === undefined ? {} : { attempt: ledger.attempt }),
    finishedAt: exit.finishedAt,
    childExit: { code: exit.code, signal: exit.signal },
    timedOut: false,
    recoveredFromWorktree: true,
  }
  await writeRunJsonAtomic(join(runDir, "outcome.json"), outcome)
  await emitRecovered(context, ledger)
  return true
}

async function readCleanChildExit(runDir: string, ledger: ReservationRunLedger): Promise<RunChildExit | undefined> {
  let exit: unknown
  try {
    exit = await readRunJson<unknown>(join(runDir, CHILD_EXIT_FILENAME))
  } catch {
    return undefined
  }
  if (typeof exit !== "object" || exit === null) return undefined
  const record = exit as Partial<RunChildExit>
  if (typeof record.finishedAt !== "string") return undefined
  const finishedAt = Date.parse(record.finishedAt)
  const startedAt = Date.parse(ledger.startedAt)
  const clean =
    record.runId === ledger.runId &&
    record.attempt === ledger.attempt &&
    record.code === 0 &&
    record.signal === null &&
    record.timedOut === false &&
    Number.isFinite(finishedAt) &&
    Number.isFinite(startedAt) &&
    finishedAt >= startedAt &&
    finishedAt < ledger.hardDeadlineAt
  return clean ? (record as RunChildExit) : undefined
}

async function emitRecovered(context: RunFinalizationContext, ledger: ReservationRunLedger): Promise<void> {
  await emitMemoryReceipt(
    context.identity.paths.runtime,
    runReceipt(ledger, "recovered"),
    context.receipts,
    context.warn,
  )
}

export async function failReservationRun(
  context: RunFinalizationContext,
  runDir: string,
  ledger: ReservationRunLedger,
  outcome: "failed" | "timed_out",
  detail?: string,
  options: { readonly recoverWorktreeTip?: boolean } = {},
): Promise<ReservationRunResult | undefined> {
  const claimed = await withRunFinalizationClaim(context.identity, runDir, ledger.runId, async () =>
    withRunTerminalGate(runDir, ledger.runId, async () => {
      if ((await readMatchingOutcome(runDir, ledger)) !== undefined) {
        return finalizeClaimedOutcome(context, runDir, ledger.runId)
      }
      const current = await readLedger(runDir, ledger.runId)
      if (current.finalizeReason === REFLECTION_HOST_STOPPING) {
        const decision: DurableFinalizationDecision = {
          outcome: "failed",
          reason: REFLECTION_HOST_STOPPING,
          ...(current.finalizeDetail === undefined ? {} : { detail: current.finalizeDetail }),
        }
        await unlinkRunArtifact(join(runDir, "launch.json"))
        await cleanupAndRecord(context, current, runDir)
        return settleReservationRun(context, runDir, current, decision)
      }
      if (options.recoverWorktreeTip) {
        const recovered = await recoverUnpublishedWorktreeTip(context, runDir, current)
        if (recovered === "hold") return
        if (recovered) return finalizeClaimedOutcome(context, runDir, current.runId)
      }
      const described = await describeUnpublishedFailure(runDir, detail)
      const decision: DurableFinalizationDecision = {
        outcome,
        reason: outcome === "timed_out" ? "deadline_exceeded" : "supervisor_failed",
        ...(described === undefined ? {} : { detail: described }),
      }
      await checkpointFailure(runDir, decision)
      await cleanupAndRecord(context, current, runDir)
      return settleReservationRun(context, runDir, current, decision)
    }),
  )
  return claimedValue(claimed)
}

const CHILD_STDERR_TAIL_BYTES = 64 * 1024
const RECOVERED_DETAIL = "recovered from the worktree tip after the supervisor died before publishing an outcome"

/**
 * A run that dies without an outcome still usually left its cause in child-stderr.log; that
 * tail leads the detail so the health fingerprint keys on the cause, and the caller's
 * description of the dead processes follows it.
 */
async function describeUnpublishedFailure(runDir: string, detail: string | undefined): Promise<string | undefined> {
  const stderrTail = (await readRunTextTail(join(runDir, "child-stderr.log"), CHILD_STDERR_TAIL_BYTES)).trim()
  const parts = [stderrTail, detail?.trim() ?? ""].filter((part) => part.length > 0)
  return parts.length === 0 ? undefined : parts.join("\n")
}

export async function overrideFailedReservationRun(
  context: RunFinalizationContext,
  runDir: string,
  ledger: ReservationRunLedger,
  detail: string,
): Promise<ReservationRunResult | undefined> {
  const claimed = await withRunFinalizationClaim(context.identity, runDir, ledger.runId, async () =>
    withRunTerminalGate(runDir, ledger.runId, async () => {
      const current = await readLedger(runDir, ledger.runId)
      const decision: DurableFinalizationDecision = {
        outcome: "failed",
        reason: "spawn_failed",
        detail,
      }
      await checkpointFailure(runDir, decision)
      await cleanupAndRecord(context, current, runDir)
      return settleReservationRun(context, runDir, current, decision)
    }),
  )
  return claimedValue(claimed)
}

export async function abandonReservationRun(
  context: RunFinalizationContext,
  runDir: string,
  ledger: ReservationRunLedger,
): Promise<ReservationRunResult | undefined> {
  const claimed = await withRunFinalizationClaim(context.identity, runDir, ledger.runId, async () =>
    withRunTerminalGate(runDir, ledger.runId, async () => {
      if ((await readMatchingOutcome(runDir, ledger)) !== undefined) {
        return finalizeClaimedOutcome(context, runDir, ledger.runId)
      }
      const current = await readLedger(runDir, ledger.runId)
      const active = (await context.reservation.readState()).active
      if ((await readMatchingOutcome(runDir, current)) !== undefined) {
        return finalizeClaimedOutcome(context, runDir, current.runId)
      }
      const abandonedAt = new Date(context.now()).toISOString()
      const precedence = await checkRunAbandonmentPrecedence(runDir, current.runId, context)
      if (precedence.decision === "finalize") {
        return finalizeClaimedOutcome(context, runDir, precedence.ledger.runId)
      }
      if (precedence.decision === "veto") return undefined
      await writeRunJsonAtomic(join(runDir, "abandoned.json"), {
        version: 1,
        runId: precedence.ledger.runId,
        outcome: "abandoned_unknown",
        abandonedAt,
        generation: precedence.ledger.startedAt,
      })
      await emitMemoryReceipt(
        context.identity.paths.runtime,
        runReceipt(precedence.ledger, "abandoned", { reason: "abandoned_unknown" }),
        context.receipts,
        context.warn,
      )
      if (active?.runId === precedence.ledger.runId) {
        const transition = await context.reservation.complete(precedence.ledger.runId, "failed")
        if (transition.launch !== undefined) context.launch?.(transition.launch)
      }
      return { runId: precedence.ledger.runId, outcome: "abandoned_unknown" as const }
    }),
  )
  return claimedValue(claimed)
}

export async function loadRunRuntime(context: Pick<RunFinalizationContext, "automaticDream">) {
  const runtime = await loadMemoryCommandsRuntime().catch(() => undefined)
  if (
    typeof runtime?.resolveFinalizationDecision === "function" &&
    typeof runtime.setAsideStaleQueue === "function" &&
    typeof runtime.validateChildEdits === "function" &&
    typeof runtime.checkpointNoChanges === "function"
  )
    return runtime
  context.automaticDream?.warnHeld("The memory runtime could not load. Check your installation.")
  return undefined
}

async function finalizeClaimedOutcome(
  context: RunFinalizationContext,
  runDir: string,
  runId: string,
): Promise<ReservationRunResult | undefined> {
  const ledger = await readLedger(runDir, runId)
  const outcome = await readRunJson<RunOutcome>(join(runDir, "outcome.json"))
  if (!runOutcomeMatchesLedger(ledger, outcome)) {
    throw new Error(`Run outcome attempt ${outcome.attempt ?? "legacy"} does not match ${ledger.attempt ?? "legacy"}`)
  }
  const runtime = await loadRunRuntime(context)
  if (!runtime) return
  const decision = await runtime.resolveFinalizationDecision(
    { ...context, withWriterLock: (operation) => writerLock(context, operation) },
    runDir,
    ledger,
    outcome,
  )
  if (!decision) return
  if ("kind" in decision) return heldRunResult(context, runDir, ledger, decision)
  return settleReservationRun(
    context,
    runDir,
    ledger,
    outcome.recoveredFromWorktree === true
      ? {
          ...decision,
          recoveredFromWorktree: true,
          detail: [decision.detail, RECOVERED_DETAIL].filter(Boolean).join("\n"),
        }
      : decision,
  )
}

async function readLedger(runDir: string, runId: string): Promise<ReservationRunLedger> {
  const ledger = parseReservationRunLedger(await readRunJson<unknown>(join(runDir, "ledger.json")))
  if (ledger.runId !== runId) throw new Error(`Finalization ledger mismatch: ${runId}`)
  return ledger
}

async function readMatchingOutcome(runDir: string, ledger: ReservationRunLedger): Promise<RunOutcome | undefined> {
  const path = join(runDir, "outcome.json")
  if (!existsSync(path)) return undefined
  const outcome = await readRunJson<RunOutcome>(path)
  return runOutcomeMatchesLedger(ledger, outcome) ? outcome : undefined
}

async function checkpointFailure(runDir: string, decision: DurableFinalizationDecision): Promise<void> {
  await updateRunLedger(join(runDir, "ledger.json"), {
    finalizeOutcome: decision.outcome,
    ...(decision.reason === undefined ? {} : { finalizeReason: decision.reason }),
    ...(decision.detail === undefined ? {} : { finalizeDetail: decision.detail }),
  })
}

function claimedValue(claimed: ClaimedRunResult<ReservationRunResult | undefined>): ReservationRunResult | undefined {
  return claimed.status === "busy" ? undefined : claimed.value
}

async function writerLock<T>(context: RunFinalizationContext, operation: () => Promise<T>): Promise<T> {
  if (context.withWriterLock !== undefined) return await context.withWriterLock(operation)
  const record = await createLockRecord("memory-write")
  return await withLock(memoryWriterLockPath(context.identity.paths.locks), record, operation, {
    waitTimeoutMs: 5_000,
  })
}
