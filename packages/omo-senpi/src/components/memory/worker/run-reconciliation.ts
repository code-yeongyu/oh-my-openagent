import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { readdir } from "@oh-my-opencode/memory-core/fs"
import { hostname as readHostname } from "node:os"
import { join } from "node:path"

import {
  decideStrandedRun,
  quarantineStrandedRun,
  LockContentionError,
  type MemoryIdentity,
  type ProcessLiveness,
  type ReservedRun,
} from "@oh-my-opencode/memory-core"

import { readRunJson } from "./run-artifacts"
import type { ReservationRunResult, ReservationStatePort } from "./run-finalization"
import { backfillRunReceipt } from "./run-receipt-backfill"
import { reconcileRunOrQuarantine } from "./run-reconciliation-ledger"
import { isReservationForeign, reconcilePrelaunch } from "./run-reconciliation-prelaunch"
import { parseReservationRunLedger, type ReservationRunLedger } from "./reservation-run-ledger"
import { emitMemoryReceipt, type MemoryReceiptsPort, type ReceiptWarn } from "../receipts-port"
import { sweepReflectionRunOrphans, type ReflectionSweepLogger } from "./run-reconciliation-sweep"
import type { SentinelWaitResult } from "./run-sentinel"
import { sweepStrandedRunTemporaries } from "./run-temporaries"

export type ReflectionRunReconcileResult = Pick<ReservationRunResult, "runId" | "outcome">

export interface ReflectionRunReconciliationOptions {
  readonly identity: MemoryIdentity
  readonly reservation: ReservationStatePort
  /** Cancels observation only; never turns a live run into a terminal outcome. */
  readonly signal?: AbortSignal
  readonly launch?: (run: ReservedRun) => void
  readonly now?: () => number
  readonly hostname?: () => string
  readonly hostId?: () => string | null | Promise<string | null>
  readonly getPidLiveness?: (pid: number) => ProcessLiveness
  readonly getProcessStartIdentity?: (pid: number) => Promise<string | null>
  readonly waitForOutcome?: (path: string, deadlineAt: number, signal?: AbortSignal) => Promise<SentinelWaitResult>
  readonly waitUntil?: (deadlineAt: number, signal?: AbortSignal) => Promise<void>
  readonly signalProcessGroup?: (pid: number, signal: NodeJS.Signals) => void
  readonly withWriterLock?: <T>(operation: () => Promise<T>) => Promise<T>
  readonly logger?: ReflectionSweepLogger
  /** Bind-time maintenance defers when another session is scheduling this identity. */
  readonly deferOnSchedulerContention?: boolean
  /**
   * "none" (the per-turn path, DESIGN.r3 c.15): a run that would need a deadline wait is left for a later
   * pass and the loop moves on; never a terminal outcome. Session start keeps "deadline".
   */
  readonly waitPolicy?: "deadline" | "none"
  readonly receipts?: MemoryReceiptsPort
  readonly warn?: ReceiptWarn
}

export type ReconcileContext = Required<Pick<ReflectionRunReconciliationOptions, "now" | "hostname">> &
  ReflectionRunReconciliationOptions

export async function reconcileReflectionRuns(
  options: ReflectionRunReconciliationOptions,
): Promise<ReflectionRunReconcileResult[]> {
  const context: ReconcileContext = {
    ...options,
    now: options.now ?? Date.now,
    hostname: options.hostname ?? readHostname,
  }
  try {
    context.signal?.throwIfAborted()
    const results: ReflectionRunReconcileResult[] = []
    const prelaunch = await reconcilePrelaunch(context)
    context.signal?.throwIfAborted()
    if (prelaunch.result !== undefined) results.push(prelaunch.result)
    await sweepStrandedRunTemporaries(
      join(options.identity.paths.reflection, "completions"),
      context.now(),
      context.getPidLiveness,
    )
    const runsDir = join(options.identity.paths.reflection, "runs")
    // One scheduler-lock read per pass. A later directory must not take the lock again: contention
    // there aborts the whole pass and drops runs this pass already settled.
    let reservation: Awaited<ReturnType<ReconcileContext["reservation"]["readState"]>> | undefined
    const readReservation = async () => {
      reservation ??= await context.reservation.readState(
        context.deferOnSchedulerContention ? { waitTimeoutMs: 0 } : undefined,
      )
      return reservation
    }
    for (const name of await directoryNames(runsDir)) {
      context.signal?.throwIfAborted()
      // A retired generation sharing an active ID must not settle that reservation.
      if (name === prelaunch.retiredRunId) continue
      const runDir = join(runsDir, name)
      const state = await readReservation()
      const active = state.active
      const foreign = active !== undefined && name === active.runId && (await isReservationForeign(active, context))
      if (!foreign) await sweepStrandedRunTemporaries(runDir, context.now(), context.getPidLiveness)
      context.signal?.throwIfAborted()
      if (["final.json", "abandoned.json", "quarantined.json"].some((file) => existsSync(join(runDir, file)))) {
        await backfillRunReceipt(options.identity.paths.runtime, runDir, options.receipts, options.warn)
        continue
      }
      if (foreign) continue
      const ledger = existsSync(join(runDir, "ledger.json")) ? await readLedgerOrUndefined(runDir) : undefined
      context.signal?.throwIfAborted()
      if (ledger === undefined) {
        // No ledger, or one that cannot be read: the active run is prelaunch's, any other run that is
        // provably dead gets its terminal sentinel here so it stops counting as live (#11920, #11976).
        if (name === state.active?.runId || name === state.pending?.runId) continue
        const settled = await settleStrandedRun(context, runDir, name)
        if (settled !== undefined) results.push(settled)
        continue
      }
      const result = await reconcileRunOrQuarantine(context, runDir, ledger)
      if (result !== undefined) results.push({ runId: result.runId, outcome: result.outcome })
    }
    context.signal?.throwIfAborted()
    await sweepReflectionRunOrphans(context)
    return results
  } catch (error) {
    if (context.deferOnSchedulerContention && error instanceof LockContentionError) return []
    throw error
  }
}

async function settleStrandedRun(
  context: ReconcileContext,
  runDir: string,
  runId: string,
): Promise<ReflectionRunReconcileResult | undefined> {
  const decision = await decideStrandedRun(runDir, context)
  context.signal?.throwIfAborted()
  // A valid ledger never reaches here: reconcileRun settles it with worktree-tip recovery.
  if (decision.kind === "keep" || decision.action === "processes-dead") return undefined
  const settled = await quarantineStrandedRun({
    runtimeDir: context.identity.paths.runtime,
    runDir,
    runId,
    decision,
    now: context.now,
    appendReceipt: (runtimeDir, input) => emitMemoryReceipt(runtimeDir, input, context.receipts, context.warn),
  })
  return settled ? { runId, outcome: "failed" } : undefined
}

async function readLedgerOrUndefined(runDir: string): Promise<ReservationRunLedger | undefined> {
  try {
    return parseReservationRunLedger(await readRunJson<unknown>(join(runDir, "ledger.json")))
  } catch {
    return undefined
  }
}

async function directoryNames(path: string): Promise<readonly string[]> {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort()
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
}
