import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import { readRunJson, runOutcomeMatchesLedger, type RunOutcome } from "./run-artifacts"
import { abandonReservationRun, finalizeRecordedOutcome } from "./run-finalization"
import { classifyRunProcess } from "./run-liveness"
import { reconcileDeadSupervisor } from "./run-reconciliation-dead-supervisor"
import { quarantineRun } from "./run-reconciliation-prelaunch"
import type { ReconcileContext, ReflectionRunReconcileResult } from "./run-reconciliation"
import { RunTerminalClaimUnrecoverableError } from "./run-terminal-claim"
import { parseReservationRunLedger, type ReservationRunLedger } from "./reservation-run-ledger"
import { waitForRunSentinel } from "./run-sentinel"

export async function reconcileRunOrQuarantine(
  context: ReconcileContext,
  runDir: string,
  ledger: ReservationRunLedger,
): Promise<ReflectionRunReconcileResult | undefined> {
  try {
    return await reconcileRun(context, runDir, ledger)
  } catch (error) {
    if (!(error instanceof RunTerminalClaimUnrecoverableError)) throw error
    const active = (
      await context.reservation.readState(context.deferOnSchedulerContention ? { waitTimeoutMs: 0 } : undefined)
    ).active
    context.signal?.throwIfAborted()
    return quarantineRun(
      context,
      runDir,
      ledger.runId,
      "terminal_claim_unrecoverable",
      ledger,
      active?.runId === ledger.runId ? active : undefined,
    )
  }
}

async function reconcileRun(
  context: ReconcileContext,
  runDir: string,
  ledger: ReservationRunLedger,
): Promise<ReflectionRunReconcileResult | undefined> {
  const outcomePath = join(runDir, "outcome.json")
  const matching = await hasMatchingOutcome(outcomePath, ledger)
  context.signal?.throwIfAborted()
  if (matching) {
    return await finalizeRecordedOutcome(context, runDir, ledger, { recovered: true })
  }
  if (ledger.launching === true && context.now() <= ledger.hardDeadlineAt) return undefined
  const supervisor = await classifyRunProcess(ledger.pid, ledger.processStart, context)
  context.signal?.throwIfAborted()
  if (ledger.queued === true && (supervisor === "alive" || supervisor === "unknown")) return undefined
  if (supervisor === "alive" || supervisor === "unknown") {
    if (context.waitPolicy === "none") return undefined
    const wait =
      context.waitForOutcome ??
      ((path, deadlineAt, signal) => waitForRunSentinel(path, deadlineAt, context.now, signal))
    await wait(outcomePath, ledger.deadlineAt, context.signal)
    // The sentinel's abort result is also "timeout". It is NOT evidence the run timed out:
    // leave its artifacts and reservation intact for the next observer before any terminal claim.
    context.signal?.throwIfAborted()
    const refreshed = parseReservationRunLedger(await readRunJson<unknown>(join(runDir, "ledger.json")))
    const matching = await hasMatchingOutcome(outcomePath, refreshed)
    context.signal?.throwIfAborted()
    if (matching) {
      return await finalizeRecordedOutcome(context, runDir, refreshed, { recovered: true })
    }
    if (refreshed.launching === true && context.now() <= refreshed.hardDeadlineAt) return undefined
    const freshSupervisor = await classifyRunProcess(refreshed.pid, refreshed.processStart, context)
    context.signal?.throwIfAborted()
    if (refreshed.queued === true && (freshSupervisor === "alive" || freshSupervisor === "unknown")) return undefined
    if (freshSupervisor === "unknown" || freshSupervisor === "absent") {
      return await abandonReservationRun(context, runDir, refreshed)
    }
    return freshSupervisor === "alive" ? undefined : await reconcileDeadSupervisor(context, runDir, refreshed)
  }
  return await reconcileDeadSupervisor(context, runDir, ledger)
}

async function hasMatchingOutcome(outcomePath: string, ledger: ReservationRunLedger): Promise<boolean> {
  if (!existsSync(outcomePath)) return false
  const outcome = await readRunJson<RunOutcome>(outcomePath)
  return runOutcomeMatchesLedger(ledger, outcome)
}
