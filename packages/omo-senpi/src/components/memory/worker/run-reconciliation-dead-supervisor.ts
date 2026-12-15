import { abandonReservationRun, failReservationRun } from "./run-finalization"
import { classifyRunProcess, signalRecordedProcessGroup, waitUntil as waitForTime } from "./run-liveness"
import type { ReservationRunLedger } from "./reservation-run-ledger"
import type { ReconcileContext, ReflectionRunReconcileResult } from "./run-reconciliation"

// The child exited on its own after the supervisor died, so a tip it committed may be complete.
const RECOVER_TIP = { recoverWorktreeTip: true } as const
const SUPERVISOR_DIED_DETAIL = "reflection supervisor died before publishing an outcome"
const CHILD_KILLED_AFTER_DEADLINE_DETAIL =
  "reflection child outlived its deadline after the supervisor died and was killed"

export async function reconcileDeadSupervisor(
  context: ReconcileContext,
  runDir: string,
  ledger: ReservationRunLedger,
): Promise<ReflectionRunReconcileResult | undefined> {
  let child = await classifyRunProcess(ledger.childPid, ledger.childProcessStart, context)
  context.signal?.throwIfAborted()
  if (child === "unknown") return await abandonReservationRun(context, runDir, ledger)
  if (child === "dead" || child === "absent") {
    return await failReservationRun(context, runDir, ledger, "failed", deadRunDetail(ledger, child), RECOVER_TIP)
  }
  if (context.waitPolicy === "none") return undefined
  const wait = context.waitUntil ?? ((deadlineAt, signal) => waitForTime(deadlineAt, context.now, signal))
  await wait(ledger.hardDeadlineAt, context.signal)
  context.signal?.throwIfAborted()
  child = await classifyRunProcess(ledger.childPid, ledger.childProcessStart, context)
  context.signal?.throwIfAborted()
  if (child === "dead")
    return await failReservationRun(context, runDir, ledger, "failed", deadRunDetail(ledger, child), RECOVER_TIP)
  if (child === "unknown") return await abandonReservationRun(context, runDir, ledger)
  const signal = context.signalProcessGroup ?? signalRecordedProcessGroup
  if (ledger.childPid !== undefined) signal(ledger.childPid, "SIGTERM")
  await wait(ledger.deadlineAt, context.signal)
  context.signal?.throwIfAborted()
  child = await classifyRunProcess(ledger.childPid, ledger.childProcessStart, context)
  context.signal?.throwIfAborted()
  if (child === "unknown") return await abandonReservationRun(context, runDir, ledger)
  if (child === "alive" && ledger.childPid !== undefined) {
    signal(ledger.childPid, "SIGKILL")
    child = await classifyRunProcess(ledger.childPid, ledger.childProcessStart, context)
    context.signal?.throwIfAborted()
  }
  return child === "dead"
    ? await failReservationRun(
        context,
        runDir,
        ledger,
        "timed_out",
        `${CHILD_KILLED_AFTER_DEADLINE_DETAIL}\n${deadProcesses(ledger)}`,
      )
    : undefined
}

function deadRunDetail(ledger: ReservationRunLedger, child: "dead" | "absent"): string {
  const childState = child === "absent" ? "no child was recorded" : "the child is dead too"
  return `${SUPERVISOR_DIED_DETAIL}; ${childState}\n${deadProcesses(ledger)}`
}

function deadProcesses(ledger: ReservationRunLedger): string {
  return `supervisor pid ${ledger.pid ?? "unknown"}, child pid ${ledger.childPid ?? "unknown"}`
}
