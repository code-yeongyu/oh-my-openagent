import type { TaskRecord } from "../state"
import { stopOwnerKey } from "../state/run-fence"
import { nowIso, reconciliationActive, type LifecycleContext } from "./context"
import { destroyResidentTask } from "./destroy"
import { endHostSessionChild } from "./host-session-end"
import { isHostSessionRecord, ownsPendingStop } from "./host-session"
import type { ReconcileOutcome } from "./types"

/**
 * A task_cancel accepted while the child was unreachable outlives the process that accepted it
 * (omo#9403): its parent shut down, or its host shard crashed, before the stop landed. Whichever
 * revival reaches the record next - session-start reconcile, daemon-loss retry, a send - finishes the
 * cancel instead: the session is ended on its host, the record is cancelled, and nothing runs.
 *
 * The session is ended FIRST. A close the host refuses or does not confirm in time returns undefined
 * and leaves the cancel pending on the record, so the next revival retries it: a cancelled record whose
 * session still runs would let the child keep working until the TTL sweep caught it. A host that answers
 * but cannot list its sessions leaves the cancel pending the same way (omo#9450).
 */
export async function finishPendingCancel(
  context: LifecycleContext,
  record: TaskRecord,
): Promise<ReconcileOutcome | undefined> {
  if (!reconciliationActive(context)) return undefined
  if (isHostSessionRecord(record)) {
    const handle = context.registry.get(record.task_id)
    // An attached handle's stop belongs to steering. Its presence alone proves nothing (#17202).
    if (handle !== undefined) {
      if (handle.hostEndAnswered?.() !== true) return undefined
    } else if ((await endHostSessionChild(context, record)).kind !== "ended") return undefined
    // Another revival may have claimed this task while the host was answering.
    if (!reconciliationActive(context) || !ownsPendingStop(record, context.store.load(record.task_id))) return undefined
  }
  const reason = record.cancel_requested?.reason
  const result = context.store.transition(record.task_id, {
    type: "cancel",
    expected_run_epoch: record.notification.run_epoch,
    ...(isHostSessionRecord(record) ? { expected_stop_owner: stopOwnerKey(record) } : {}),
    timestamp: nowIso(context),
    ...(reason === undefined ? {} : { error_message: reason }),
  })
  if (!result.applied) return undefined
  context.store.appendEvent(record.task_id, {
    type: "cancelled",
    payload: { previous_status: record.status, finished_on: "revival", ...(reason === undefined ? {} : { reason }) },
  })
  await destroyResidentTask(context, record.task_id, "cancel")
  return { task_id: record.task_id, kind: "resumed", reason: "pending cancel finished" }
}
