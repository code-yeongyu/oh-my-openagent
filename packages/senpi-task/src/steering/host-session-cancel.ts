import { log } from "@oh-my-opencode/utils"

import { isHostSessionRecord, ownsPendingStop, type HostSessionEnd } from "../lifecycle/host-session"
import type { ManagedChildHandle } from "../manager/child-handle"
import type { TaskRecord } from "../state"
import { withDroppedSteeringNotice } from "../state/queued-steering"
import { stopOwnerKey } from "../state/run-fence"
import { staleCancel } from "./stale-run"
import type { CancelOutcome, SteeringPort } from "./types"

type HostSessionCancelDeps = {
  readonly port: SteeringPort
  readonly clearPersistedQueue: (taskId: string) => void
  readonly cancelPending: (record: TaskRecord, reason?: string) => CancelOutcome
}

type CancelAttempt = {
  readonly record: TaskRecord
  readonly current: () => boolean
  pendingReason?: string
}

/**
 * A task session can outlive both its connection and its parent. Persist the obligation before
 * sending anything, then publish cancellation only after the host confirms the end (#11765, #17202).
 * The obligation outlives a bounded retry driver: join a live attempt, not an exhausted one (#11793).
 */
export function createHostSessionCancel(deps: HostSessionCancelDeps) {
  const { port } = deps
  const active = new Map<string, CancelAttempt>()
  const nowIso = (): string => new Date(port.now()).toISOString()

  return async function cancelHostSession(
    record: TaskRecord,
    handle: ManagedChildHandle | undefined,
    reason: string | undefined,
  ): Promise<CancelOutcome> {
    const taskId = record.task_id
    const epoch = record.notification.run_epoch
    const previous = active.get(taskId)
    if (previous?.current() && ownsPendingStop(previous.record, record))
      return deps.cancelPending(record, previous.pendingReason)
    const recovering = handle?.transportRecovering?.() === true
    let requested = false
    const fresh =
      record.cancel_requested === undefined
        ? port.store.mutate(taskId, (current) => {
            if (!ownsPendingStop(record, current) || current.cancel_requested !== undefined) return current
            requested = true
            const message = withDroppedSteeringNotice(reason, current.pending_steering?.length ?? 0)
            return {
              ...current,
              cancel_requested: { requested_at: nowIso(), ...(message !== undefined ? { reason: message } : {}) },
            }
          })
        : record
    if (fresh === null || !ownsPendingStop(record, fresh)) return staleCancel(fresh ?? record)
    const errorMessage = fresh.cancel_requested?.reason
    if (requested)
      port.store.appendEvent(taskId, {
        type: "cancel_requested",
        payload: { unreachable: handle === undefined || recovering, ...(reason !== undefined ? { reason } : {}) },
      })
    const cancel = port.destruction.hostSessionCancel
    if (cancel === undefined && handle === undefined) return deps.cancelPending(record)
    if (previous !== undefined) port.stopSettled?.(taskId, undefined)
    const current = cancel?.capture(record.parent_session_id) ?? (() => true)
    const attempt: CancelAttempt = { record, current }
    active.set(taskId, attempt)
    port.stopRequested?.(taskId)
    let confirmedOwner: string | undefined
    const settle = (): void => {
      if (active.get(taskId) !== attempt) return
      active.delete(taskId)
      port.stopSettled?.(taskId, confirmedOwner)
    }
    let cancelPendingHandle: (() => Promise<void>) | undefined
    let finishRun: Promise<boolean> | undefined
    const finishOnce = (): Promise<boolean> => {
      finishRun ??= (async (): Promise<boolean> => {
        if (!current() || !ownsPendingStop(record, port.store.load(taskId))) {
          void cancelPendingHandle?.()
          return false
        }
        // The outcome tracker may have to retry this write. Give it the original proof,
        // never one derived from the record it finds after the failure.
        confirmedOwner = stopOwnerKey(record)
        const runStats = port.runStatsSnapshot(taskId)
        const result = port.store.transition(taskId, {
          type: "cancel",
          timestamp: nowIso(),
          expected_run_epoch: epoch,
          expected_stop_owner: confirmedOwner,
          ...(errorMessage !== undefined ? { error_message: errorMessage } : {}),
          ...(runStats !== undefined ? { run_stats: runStats } : {}),
        })
        if (!result.applied) {
          void cancelPendingHandle?.()
          return false
        }
        void cancelPendingHandle?.()
        deps.clearPersistedQueue(taskId)
        port.store.appendEvent(taskId, {
          type: "cancelled",
          payload: { previous_status: record.status, ...(errorMessage !== undefined ? { reason: errorMessage } : {}) },
        })
        await port.destruction.destroyResidentTask(taskId, "cancel")
        return true
      })()
      return finishRun
    }
    const run = async (): Promise<CancelOutcome> => {
      let driving = false
      try {
        if (!current()) return deps.cancelPending(record)
        const first = await firstEnd(port, record, current, handle)
        cancelPendingHandle = first.pendingHandle?.cancel
        const end = first.end
        if (!current()) {
          void cancelPendingHandle?.()
          return deps.cancelPending(record)
        }
        if (end.kind !== "ended") {
          if (!ownsPendingStop(record, port.store.load(taskId))) {
            void cancelPendingHandle?.()
            return deps.cancelPending(record)
          }
          attempt.pendingReason = end.kind === "pending" ? "close_pending" : end.reason
          if (cancel !== undefined) {
            cancel.drive(record, {
              active: current,
              ended: async () => {
                await finishOnce()
              },
              ...(first.pendingHandle === undefined ? {} : { pendingConfirm: first.pendingHandle.settled }),
              settle: () => {
                void cancelPendingHandle?.()
                settle()
              },
            })
            driving = true
          } else if (first.pendingHandle !== undefined) {
            // Even without a lifecycle driver, keep waiting for the in-flight handle close proof
            // and settle once it answers (fenced by current() + stopOwnerKey).
            driving = true
            void first.pendingHandle.settled
              .then(async (closed) => {
                if (closed && current() && ownsPendingStop(record, port.store.load(taskId))) {
                  await finishOnce()
                }
              })
              .finally(() => {
                void cancelPendingHandle?.()
                settle()
              })
          }
          return deps.cancelPending(record, attempt.pendingReason)
        }
        if (!(await finishOnce())) {
          const latest = port.store.load(taskId)
          if (latest === null) return { kind: "not_found", reason: `Task ${taskId} no longer exists.` }
          if (ownsPendingStop(record, latest)) return deps.cancelPending(latest, "cancel_write_pending")
          const status = latest.status
          const reason =
            status === "running" || status === "paused"
              ? `Task ${taskId}: the owner changed before the stop could be recorded.`
              : `Task ${taskId} is already ${status}.`
          return { kind: "noop", task_id: taskId, status, reason }
        }
        return {
          kind: "cancelled",
          task_id: taskId,
          previous_status: record.status,
          ...((record.pending_steering?.length ?? 0) > 0
            ? { undelivered_messages: record.pending_steering?.length }
            : {}),
        }
      } finally {
        if (!driving) settle()
      }
    }
    if (!recovering) return run()
    void run().catch((error: unknown) => {
      log("senpi-task deferred cancel of an unreachable child failed", { taskId, error: String(error) })
    })
    return deps.cancelPending(record)
  }
}

type FirstEndResult = {
  readonly end: HostSessionEnd | { readonly kind: "ended"; readonly via: "handle" }
  readonly pendingHandle?: { readonly settled: Promise<boolean>; readonly cancel: () => Promise<void> }
}

async function firstEnd(
  port: SteeringPort,
  record: TaskRecord,
  current: () => boolean,
  handle?: ManagedChildHandle,
): Promise<FirstEndResult> {
  const taskId = record.task_id
  if (handle?.stopWhenReachable !== undefined && handle.hasExited?.() !== true) {
    try {
      await handle.stopWhenReachable()
      // A non-host runner with a deferred stop has no separate daemon session to prove.
      if (!isHostSessionRecord(record)) return { end: { kind: "ended", via: "handle" } }
    } catch (error) {
      log("senpi-task host session stop did not reach its child", { taskId, error: String(error) })
    }
  }
  if (handle?.hostEndAnswered?.() === true) return { end: { kind: "ended", via: "handle" } }
  const pendingHandle = handle?.pendingHostEnd?.()
  if (!current() || !ownsPendingStop(record, port.store.load(taskId))) {
    void pendingHandle?.cancel()
    return { end: { kind: "not_ended", reason: "owner_changed" } }
  }
  const cancel = port.destruction.hostSessionCancel
  if (cancel === undefined) {
    if (pendingHandle !== undefined) {
      return { end: { kind: "pending", settled: pendingHandle.settled }, pendingHandle }
    }
    return { end: { kind: "not_ended", reason: "host_unknown" } }
  }
  // Dual-path confirmation (#17468): keep listening on the old connection AND start the
  // fresh-connection check in parallel at closeGraceMs. First valid proof wins immediately.
  const freshEnd = cancel.end(record, current).catch((error: unknown): HostSessionEnd => {
    log("senpi-task host session cancel could not confirm the end", { taskId, error: String(error) })
    return { kind: "not_ended", reason: "end_failed" }
  })
  if (pendingHandle === undefined) return { end: await freshEnd }
  const handleConfirmed = new Promise<FirstEndResult>((resolve) => {
    void pendingHandle.settled.then(
      (closed) => {
        if (closed) resolve({ end: { kind: "ended", via: "handle" }, pendingHandle })
      },
      () => undefined,
    )
  })
  return await Promise.race([handleConfirmed, freshEnd.then((end): FirstEndResult => ({ end, pendingHandle }))])
}
