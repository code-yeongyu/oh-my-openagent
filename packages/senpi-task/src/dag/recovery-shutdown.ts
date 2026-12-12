// The shutdown pause: every live run of the session this host holds (or whose holder is gone) is
// paused, and the pause write hands this host's lease over as the previous holder (#15125).
import { dagRunPausedEvent } from "./events"
import { listRunRecords, recoveryJournal, type RecoverableRecord, type RecoveryContext } from "./recovery"
import { acquireDagRunAsync, dagRunEligibility, type DagRunReservation } from "./run-acquisition"
import type { DagRunId } from "./types"

export async function pauseRunsForShutdown(
  context: RecoveryContext,
  parentSessionId: string,
  held: ReadonlyMap<DagRunId, DagRunReservation> = new Map(),
): Promise<readonly DagRunId[]> {
  const paused: DagRunId[] = []
  for (const observed of listRunRecords(context.store)) {
    // Decided on the fresh record under the run lock like every other entry: a live run of this
    // session that no other live process holds. The acquisition records this host's lease, which the
    // pause write then hands over as the previous holder.
    const taking = acquireDagRunAsync<RecoverableRecord>(context.store, observed.runId, {
      operation: "shutdown pause",
      probe: context,
      ...(held.has(observed.runId)
        ? { reservation: held.get(observed.runId) }
        : { reservations: context.reservations }),
      eligible: dagRunEligibility.shutdownPause(parentSessionId),
    })
    const acquired = taking instanceof Promise ? await taking : taking
    if (acquired.kind !== "acquired") continue
    try {
      context.stopAdmission?.(observed.runId)
      const committed = context.store.withAsyncJournalLock(observed.runId, () =>
        recoveryJournal(context, acquired.record).append(dagRunPausedEvent({ reason: "session_shutdown" })),
      )
      if (committed instanceof Promise) await committed
    } finally {
      if (!held.has(observed.runId)) acquired.reservation?.release()
    }
    paused.push(observed.runId)
  }
  return paused
}
