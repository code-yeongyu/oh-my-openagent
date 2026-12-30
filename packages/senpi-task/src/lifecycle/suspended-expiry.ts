import { randomUUID } from "node:crypto"
import type { TaskRecord } from "../state"
import { salvageCrashedIsolation } from "../isolation"
import { type LifecycleContext, nowIso } from "./context"
import { destroyResidentTask } from "./destroy"
import { endClosingFallbackChild } from "./fallback-closing-child"
import { DEFAULT_HOST_SESSION_RETRY_POLICY, isHostSessionRecord } from "./host-session"
import { terminateClaimedChild } from "./revive-rollback"
import { recoveryFailureNotice } from "../completion/recovery-failure-notice"
import { withDroppedSteeringNotice } from "../state/queued-steering"

type StopRetry = { token: string; epoch: number; attempt: number; retryAt: number }
const stopRetries = new WeakMap<LifecycleContext, StopRetryLedger>()

function holdsStopRetry(context: LifecycleContext, record: TaskRecord | null, retry: StopRetry): boolean {
  return (
    record !== null &&
    record.residency_claim === retry.token &&
    record.notification.run_epoch === retry.epoch &&
    record.host_pid === context.hostPid &&
    (record.status === "pending" || record.status === "running")
  )
}

class StopRetryLedger extends Map<string, StopRetry> {
  releaseObsolete(context: LifecycleContext, records: readonly TaskRecord[]): void {
    if (this.size === 0) return
    const missing = new Set(this.keys())
    for (const record of records) {
      const retry = this.get(record.task_id)
      if (retry === undefined) continue
      missing.delete(record.task_id)
      if (!holdsStopRetry(context, record, retry)) this.delete(record.task_id)
    }
    for (const id of missing) this.delete(id)
  }
}

export function stopRetryLedger(context: LifecycleContext): StopRetryLedger {
  let ledger = stopRetries.get(context)
  if (ledger === undefined) {
    ledger = new StopRetryLedger()
    stopRetries.set(context, ledger)
  }
  return ledger
}

export function disposeStopRetries(context: LifecycleContext): void {
  stopRetries.delete(context)
}

export function isSuspensionExpiry(record: TaskRecord): boolean {
  return (
    record.killed === true &&
    (record.failure_kind === "suspended_unresumable" ||
      (record.failure_kind === "session_unavailable" &&
        record.error_message?.startsWith("suspended_unresumable:") === true))
  )
}

const expiriesInFlight = new WeakMap<LifecycleContext, Map<string, number>>()

/** An expiry of this child is running: from before its claim until its terminal write or its return. */
export function expiryInFlight(context: LifecycleContext, taskId: string): boolean {
  return (expiriesInFlight.get(context)?.get(taskId) ?? 0) > 0
}

/**
 * Claim the stopped run BEFORE any close I/O. Keep suspended residency, with killed as the existing
 * no-revival fence; neither cold revival nor session_start may take a new residency claim. The
 * durable failure kind also lets a new lifecycle finish this operation after a crash.
 */
export async function expireSuspendedChild(
  context: LifecycleContext,
  observed: TaskRecord,
  parentLive: () => boolean,
): Promise<void> {
  const running = expiriesInFlight.get(context) ?? new Map<string, number>()
  expiriesInFlight.set(context, running)
  running.set(observed.task_id, (running.get(observed.task_id) ?? 0) + 1)
  try {
    await expireOnce(context, observed, parentLive)
  } finally {
    const left = (running.get(observed.task_id) ?? 1) - 1
    if (left > 0) running.set(observed.task_id, left)
    else running.delete(observed.task_id)
    const retry = stopRetries.get(context)?.get(observed.task_id)
    if (retry !== undefined && !holdsStopRetry(context, context.store.load(observed.task_id), retry))
      stopRetries.get(context)?.delete(observed.task_id)
  }
}

async function expireOnce(context: LifecycleContext, observed: TaskRecord, parentLive: () => boolean): Promise<void> {
  const retries = stopRetryLedger(context)
  const previous = retries.get(observed.task_id)
  const retry = previous !== undefined && holdsStopRetry(context, observed, previous) ? previous : undefined
  if (retry !== undefined && context.now() < retry.retryAt) return
  const token = retry?.token ?? randomUUID()
  const cause = observed.revival_deferred_reason ?? observed.suspension_reason ?? "parent session restarted"
  const reason = observed.error_message?.startsWith("suspended_unresumable:")
    ? observed.error_message
    : `suspended_unresumable:${cause}`
  let claimed = false
  const record =
    retry === undefined
      ? context.store.mutate(observed.task_id, (fresh) => {
          if (
            !parentLive() ||
            (fresh.residency_state === "resident" &&
              fresh.suspension_reason === undefined &&
              fresh.recovery_deadline_at === undefined &&
              !isSuspensionExpiry(fresh)) ||
            (fresh.status !== "pending" && fresh.status !== "running") ||
            fresh.notification.run_epoch !== observed.notification.run_epoch ||
            fresh.residency_claim !== observed.residency_claim ||
            fresh.cancel_requested !== undefined ||
            (fresh.killed === true && !isSuspensionExpiry(fresh))
          )
            return fresh
          claimed = true
          return {
            ...fresh,
            killed: true,
            failure_kind: "suspended_unresumable",
            error_message: reason,
            host_pid: context.hostPid,
            residency_claim: token,
            ...(isHostSessionRecord(fresh)
              ? {
                  fallback_closing_child: {
                    host_session: fresh.host_session,
                    requires_confirmation: true,
                  },
                }
              : {}),
          }
        })
      : context.store.load(observed.task_id)
  if (
    record === null ||
    (!claimed && retry === undefined) ||
    !parentLive() ||
    record.residency_claim !== token ||
    record.host_pid !== context.hostPid ||
    record.notification.run_epoch !== observed.notification.run_epoch ||
    (record.status !== "pending" && record.status !== "running")
  )
    return
  if (claimed)
    context.store.appendEvent(record.task_id, {
      type: "live_parent_expiry_claimed",
      payload: { cause },
    })
  const pending = retry ?? { token, epoch: record.notification.run_epoch, attempt: 0, retryAt: 0 }
  retries.set(record.task_id, pending)
  pending.retryAt = Number.POSITIVE_INFINITY
  let closed: boolean
  try {
    closed = isHostSessionRecord(record)
      ? await endClosingFallbackChild(context, record)
      : await stopLocalChild(context, record)
  } finally {
    // Reuse the deferred-revival ladder, capped at its sustained five-minute interval. Keep our
    // existing claim across unconfirmed local stops: a timer tick must not rewrite or re-claim it.
    const backoff = DEFAULT_HOST_SESSION_RETRY_POLICY.deferredRetryBackoffMs
    pending.retryAt = context.now() + (backoff[Math.min(pending.attempt, backoff.length - 1)] ?? 300_000)
    pending.attempt += 1
  }
  if (!isHostSessionRecord(record) && !closed) return
  if (
    closed &&
    record.isolation !== undefined &&
    record.isolation.merge_result === undefined &&
    context.isolation !== undefined
  ) {
    await salvageCrashedIsolation(
      {
        runtime: context.isolation,
        stateDir: context.store.stateDir,
        mutate: (taskId, mutation) => context.store.mutate(taskId, mutation),
      },
      record,
    )
  }
  const fresh = context.store.load(record.task_id)
  if (
    fresh === null ||
    fresh.residency_claim !== token ||
    fresh.notification.run_epoch !== record.notification.run_epoch ||
    (fresh.status !== "pending" && fresh.status !== "running")
  )
    return
  const closureMessage = recoveryFailureNotice(fresh, closed)
  // The failure message and the steer_dropped event count the same queue: the one this mutate clears (#10866).
  let undelivered = 0
  context.store.mutate(record.task_id, (current) => {
    undelivered = current.pending_steering?.length ?? 0
    const { pending_steering: _undelivered, ...rest } = current
    return rest
  })
  const message = withDroppedSteeringNotice(closureMessage, undelivered)
  if (undelivered > 0)
    context.store.appendEvent(record.task_id, {
      type: "steer_dropped",
      payload: { count: undelivered, reason: "target_gone" },
    })
  // Dispose/release before notification. This is NOT a cancellation: externally caused failure
  // must take the normal fail transition so the waiting parent receives one result.
  context.dequeuePending(record.task_id)
  context.kernelToolBindings?.release(record.task_id)
  context.store.transition(record.task_id, {
    type: "dispose",
    timestamp: nowIso(context),
  })
  const result = context.store.transition(record.task_id, {
    type: "fail",
    timestamp: nowIso(context),
    error_message: message,
    failure_kind: "suspended_unresumable",
    killed: true,
  })
  context.registry.forget(record.task_id, { path: "end" })
  retries.delete(record.task_id)
  if (result.applied)
    context.store.appendEvent(record.task_id, {
      type: "suspended_unresumable",
      payload: { cause, confirmed_stop: closed, undelivered_messages: undelivered },
    })
}

async function stopLocalChild(context: LifecycleContext, record: TaskRecord): Promise<boolean> {
  if (context.failedTeardowns.has(record.task_id)) return false
  if (
    record.execution_mode === "process" &&
    !(await terminateClaimedChild(context, record, () => context.hostRetry.wait(context.orphanKillDelayMs)))
  )
    return false
  // Expiry owns the queue and the terminal result after the stop. Teardown must not publish a
  // separate lost result through forget(end) before that result includes the undelivered count.
  await destroyResidentTask(context, record.task_id, "revive_failure")
  return true
}
