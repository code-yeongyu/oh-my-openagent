import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { readdir, rm, stat } from "@oh-my-opencode/memory-core/fs"
import { hostname as readHostname } from "node:os"
import { join } from "node:path"

import {
  currentLauncherMachineId,
  decideStrandedRun,
  quarantineStrandedRun,
  LockContentionError,
  type MemoryIdentity,
  type ProcessLiveness,
  type ReservationState,
  type ReservedRun,
} from "@oh-my-opencode/memory-core"

import { readRunJson, writeRunJsonAtomic } from "./run-artifacts"
import type { ReservationRunResult, ReservationStatePort } from "./run-finalization"
import { backfillRunReceipt, runReceiptStamp } from "./run-receipt-backfill"
import { reconcileRunOrQuarantine } from "./run-reconciliation-ledger"
import { reconcilePrelaunch } from "./run-reconciliation-prelaunch"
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
  readonly machineId?: () => Promise<string | null>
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
  /** Called when a pass completes, with how many run directories it could not mark reconciled. */
  /**
   * Called once per finished pass: `unsettledRuns` run directories still need a pass, and `keptCompletionTemporaries`
   * completion temporaries were too fresh (or their owner too alive) to remove yet.
   */
  readonly onPassComplete?: (state: {
    readonly unsettledRuns: number
    readonly keptCompletionTemporaries: number
  }) => void
}

/**
 * Marks a terminal run directory whose receipt is backfilled and which holds no temporary, so later
 * passes skip it. A terminal run never changes again; re-reading every one of them on every pass made
 * a pass grow with every run the identity ever kept (#12355). The marker is honoured only while it is
 * newer than the run's ledger and terminal sentinels. A rewrite that lands on the marker's own
 * timestamp is caught by the receipt identity stored in the marker.
 */
const RUN_RECONCILED_MARKER = "reconciled.json"
const RUN_STATE_FILES = ["ledger.json", "final.json", "abandoned.json", "quarantined.json"] as const

export type ReconcileContext = Required<Pick<ReflectionRunReconciliationOptions, "now" | "hostname" | "machineId">> &
  ReflectionRunReconciliationOptions

export async function reconcileReflectionRuns(
  options: ReflectionRunReconciliationOptions,
): Promise<ReflectionRunReconcileResult[]> {
  const context: ReconcileContext = {
    ...options,
    now: options.now ?? Date.now,
    hostname: options.hostname ?? readHostname,
    machineId: options.machineId ?? currentLauncherMachineId,
  }
  try {
    context.signal?.throwIfAborted()
    const results: ReflectionRunReconcileResult[] = []
    const prelaunch = await reconcilePrelaunch(context)
    context.signal?.throwIfAborted()
    if (prelaunch.result !== undefined) results.push(prelaunch.result)
    const keptCompletionTemporaries = await sweepStrandedRunTemporaries(
      join(options.identity.paths.reflection, "completions"),
      context.now(),
      context.getPidLiveness,
    )
    const runsDir = join(options.identity.paths.reflection, "runs")
    let unsettledRuns = 0
    let reservation: ReservationState | undefined
    const reserved = async (): Promise<ReservationState> => {
      reservation ??= await context.reservation.readState(
        context.deferOnSchedulerContention ? { waitTimeoutMs: 0 } : undefined,
      )
      return reservation
    }
    for (const name of await directoryNames(runsDir)) {
      context.signal?.throwIfAborted()
      // A retired-generation dir shares the active reservation's id; settling it through the
      // normal path would complete the live reservation, so it waits for a later pass.
      if (name === prelaunch.retiredRunId) {
        unsettledRuns += 1
        continue
      }
      const runDir = join(runsDir, name)
      if (await isReconciledRun(runDir)) continue
      const keptTemporaries = await sweepStrandedRunTemporaries(runDir, context.now(), context.getPidLiveness)
      context.signal?.throwIfAborted()
      if (["final.json", "abandoned.json", "quarantined.json"].some((file) => existsSync(join(runDir, file)))) {
        const backfilled = await backfillRunReceipt(
          options.identity.paths.runtime,
          runDir,
          options.receipts,
          options.warn,
        )
        const marked =
          backfilled.written && keptTemporaries === 0 && (await markReconciled(runDir, name, backfilled.stamp))
        if (!marked) unsettledRuns += 1
        continue
      }
      unsettledRuns += 1
      const ledger = existsSync(join(runDir, "ledger.json")) ? await readLedgerOrUndefined(runDir) : undefined
      context.signal?.throwIfAborted()
      if (ledger === undefined) {
        // No ledger, or one that cannot be read: the active run is prelaunch's, any other run that is
        // provably dead gets its terminal sentinel here so it stops counting as live (#11920, #11976).
        const state = await reserved()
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
    options.onPassComplete?.({ unsettledRuns, keptCompletionTemporaries })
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

/**
 * Publishes the reconciled marker for the generation the pass appended (`appended`), and only while the run still holds
 * that generation: checked before the write and again after it, removing the marker when a rewrite landed in between.
 * A rewrite after the second check is newer than the marker, or ties it and differs in stamp, so a later pass rereads it.
 */
async function markReconciled(runDir: string, runId: string, appended: string | undefined): Promise<boolean> {
  if ((await runReceiptStamp(runDir)) !== appended) return false
  const marker = join(runDir, RUN_RECONCILED_MARKER)
  await writeRunJsonAtomic(marker, { version: 1, runId, ...(appended === undefined ? {} : { receipt: appended }) })
  if ((await runReceiptStamp(runDir)) === appended) return true
  await rm(marker, { force: true })
  return false
}

async function readLedgerOrUndefined(runDir: string): Promise<ReservationRunLedger | undefined> {
  try {
    return parseReservationRunLedger(await readRunJson<unknown>(join(runDir, "ledger.json")))
  } catch {
    return undefined
  }
}

async function isReconciledRun(runDir: string): Promise<boolean> {
  const markerPath = join(runDir, RUN_RECONCILED_MARKER)
  const marked = await modifiedAt(markerPath)
  if (marked === undefined) return false
  let tied = false
  for (const file of RUN_STATE_FILES) {
    const changed = await modifiedAt(join(runDir, file))
    if (changed === undefined) continue
    if (changed > marked) return false
    if (changed === marked) tied = true
  }
  if (!tied) return true
  let recorded: { readonly receipt?: unknown }
  try {
    recorded = await readRunJson(markerPath)
  } catch {
    return false
  }
  return recorded.receipt === (await runReceiptStamp(runDir))
}

async function modifiedAt(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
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
