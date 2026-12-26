import { log } from "@oh-my-opencode/utils"

import { CANCEL_UNCONFIRMED_BOUND_MS, ownsPendingStop, type HostSessionCancelDriver } from "../lifecycle/host-session"
import { firstHostSessionEnd } from "./host-session-cancel-first-end"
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
  driver?: HostSessionCancelDriver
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
    if (previous?.current() && ownsPendingStop(previous.record, record)) {
      if (record.cancel_requested?.unconfirmed_at !== undefined && previous.driver !== undefined) {
        const retried = await previous.driver.retryNow()
        if (retried.kind === "ended" && port.store.load(taskId)?.status === "cancelled") {
          return {
            kind: "cancelled",
            task_id: taskId,
            previous_status: record.status,
            ...((record.pending_steering?.length ?? 0) > 0
              ? { undelivered_messages: record.pending_steering?.length }
              : {}),
          }
        }
        return deps.cancelPending(
          record,
          retried.kind === "pending"
            ? "close_pending"
            : retried.kind === "not_ended"
              ? retried.reason
              : previous.pendingReason,
        )
      }
      return deps.cancelPending(record, previous.pendingReason)
    }
    const recovering = handle?.transportRecovering?.() === true
    let requested = false
    const fresh =
      record.cancel_requested === undefined
        ? port.store.mutate(taskId, (current) => {
            if (!ownsPendingStop(record, current) || current.cancel_requested !== undefined) return current
            requested = true
            const timestamp = nowIso()
            const message = withDroppedSteeringNotice(reason, current.pending_steering?.length ?? 0)
            return {
              ...current,
              updated_at: timestamp,
              cancel_requested: { requested_at: timestamp, ...(message !== undefined ? { reason: message } : {}) },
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
    let cancelBoundTimer: (() => void) | undefined
    const disarmBound = (): void => {
      cancelBoundTimer?.()
      cancelBoundTimer = undefined
    }
    const settle = (): void => {
      if (confirmedOwner !== undefined || port.store.load(taskId)?.cancel_requested?.unconfirmed_at !== undefined) {
        disarmBound()
      }
      if (active.get(taskId) !== attempt) return
      active.delete(taskId)
      port.stopSettled?.(taskId, confirmedOwner)
    }
    const markUnconfirmed = (unconfirmedReason: string): void => {
      disarmBound()
      if (!current() || !ownsPendingStop(record, port.store.load(taskId))) return
      const timestamp = nowIso()
      let marked = false
      port.store.mutate(taskId, (latest) => {
        if (!ownsPendingStop(record, latest) || latest.cancel_requested === undefined) return latest
        if (latest.cancel_requested.unconfirmed_at !== undefined) return latest
        marked = true
        return {
          ...latest,
          updated_at: timestamp,
          cancel_requested: {
            ...latest.cancel_requested,
            unconfirmed_at: timestamp,
            unconfirmed_reason: unconfirmedReason,
          },
        }
      })
      if (!marked) return
      if (port.releaseUnconfirmedStop !== undefined) port.releaseUnconfirmedStop(taskId)
      else port.releaseTaskLeases?.(taskId)
    }
    let cancelPendingHandle: (() => Promise<void>) | undefined
    let finishRun: Promise<boolean> | undefined
    const finishOnce = (): Promise<boolean> => {
      disarmBound()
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
    const requestedAtMs = Date.parse(fresh.cancel_requested?.requested_at ?? "")
    if (fresh.cancel_requested?.unconfirmed_at === undefined && cancel?.armUnconfirmedBound !== undefined) {
      const elapsed = Number.isFinite(requestedAtMs) ? Math.max(0, port.now() - requestedAtMs) : 0
      const remaining = Math.max(0, CANCEL_UNCONFIRMED_BOUND_MS - elapsed)
      if (remaining === 0) markUnconfirmed("cancel_bound_expired")
      else
        cancelBoundTimer = cancel.armUnconfirmedBound(remaining, () =>
          markUnconfirmed(attempt.pendingReason ?? "cancel_bound_expired"),
        )
    }
    const run = async (): Promise<CancelOutcome> => {
      let driving = false
      try {
        if (!current()) return deps.cancelPending(record)
        const first = await firstHostSessionEnd(port, record, current, handle)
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
          const elapsedMs = Number.isFinite(requestedAtMs) ? Math.max(0, port.now() - requestedAtMs) : 0
          const remainingUnconfirmedMs = Math.max(0, CANCEL_UNCONFIRMED_BOUND_MS - elapsedMs)
          if (remainingUnconfirmedMs === 0) markUnconfirmed(attempt.pendingReason)
          if (cancel !== undefined) {
            attempt.driver = cancel.drive(fresh, {
              active: current,
              ended: async () => {
                await finishOnce()
              },
              remainingUnconfirmedMs,
              onUnconfirmed: markUnconfirmed,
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
