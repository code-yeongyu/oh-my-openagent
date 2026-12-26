import { log } from "@oh-my-opencode/utils"

import type { TaskRecord } from "../state"
import { claimantAlive, nowIso, reconciliationActive, TERMINAL_STATUSES, type LifecycleContext } from "./context"
import { retriesDisposed } from "./deferred-revival"
import { CANCEL_UNCONFIRMED_BOUND_MS, isHostSessionRecord, ownsPendingStop } from "./host-session"
import { driveHostSessionCancel } from "./host-session-cancel-driver"
import { finishPendingCancel } from "./pending-cancel"
import type { ReconcileOutcome } from "./types"

export type UnconfirmedCancelScope = {
  readonly parentSessionId?: string
  readonly socket?: string
  readonly includePending?: boolean
}

const activePasses = new WeakMap<LifecycleContext, Set<string>>()
const restartCleanups = new WeakMap<LifecycleContext, Set<() => void>>()

function passKeysOf(context: LifecycleContext): Set<string> {
  const existing = activePasses.get(context)
  if (existing !== undefined) return existing
  const created = new Set<string>()
  activePasses.set(context, created)
  return created
}

function cleanupsOf(context: LifecycleContext): Set<() => void> {
  const existing = restartCleanups.get(context)
  if (existing !== undefined) return existing
  const created = new Set<() => void>()
  restartCleanups.set(context, created)
  return created
}

export function disposeRestartCancelTimers(context: LifecycleContext): void {
  const timers = restartCleanups.get(context)
  if (timers === undefined) return
  for (const cancel of timers) cancel()
  timers.clear()
}

export function scheduleCancelBound(context: LifecycleContext, ms: number, onExpire: () => void): () => void {
  const custom = context.hostRetry.scheduleUnconfirmedBound
  if (custom !== undefined) return custom(ms, onExpire)
  const timer = setTimeout(onExpire, Math.max(0, ms))
  timer.unref?.()
  return () => clearTimeout(timer)
}

function collectCandidates(context: LifecycleContext, scope: UnconfirmedCancelScope): readonly TaskRecord[] {
  return context.store.list().records.filter((record) => {
    if (TERMINAL_STATUSES.has(record.status)) return false
    if (record.cancel_requested === undefined) return false
    if (scope.includePending !== true && record.cancel_requested.unconfirmed_at === undefined) return false
    if (!isHostSessionRecord(record)) return false
    if (scope.socket !== undefined && record.host_session.socket !== scope.socket) return false
    if (scope.parentSessionId !== undefined && record.parent_session_id !== scope.parentSessionId) return false
    if (scope.parentSessionId === undefined && scope.socket === undefined) {
      if (context.registry.ownsRecord?.(record) === false) return false
    }
    if (context.registry.get(record.task_id) !== undefined) return false
    if (record.host_pid !== undefined && record.host_pid !== context.hostPid && claimantAlive(context, record)) {
      return false
    }
    return true
  })
}

export function hasUnconfirmedCancels(context: LifecycleContext, scope: UnconfirmedCancelScope = {}): boolean {
  return collectCandidates(context, scope).length > 0
}

export async function retryUnconfirmedCancels(
  context: LifecycleContext,
  scope: UnconfirmedCancelScope = {},
): Promise<readonly ReconcileOutcome[]> {
  if (!reconciliationActive(context)) return []
  const passKey = `${scope.parentSessionId ?? "*"}::${scope.socket ?? "*"}::${scope.includePending === true ? "all" : "unconfirmed"}`
  const keys = passKeysOf(context)
  if (keys.has(passKey)) return []
  const candidates = collectCandidates(context, scope)
  if (candidates.length === 0) return []
  keys.add(passKey)
  const outcomes: ReconcileOutcome[] = []
  try {
    if (scope.socket !== undefined) context.hostSessionProbe.refresh(scope.socket)
    else context.hostSessionProbe.refresh()
    for (const candidate of candidates) {
      if (!reconciliationActive(context)) break
      const fresh = context.store.load(candidate.task_id)
      if (fresh === null || TERMINAL_STATUSES.has(fresh.status) || fresh.cancel_requested === undefined) continue
      try {
        const outcome = await finishPendingCancel(context, fresh)
        if (outcome !== undefined) {
          outcomes.push(outcome)
          continue
        }
        if (scope.includePending === true) {
          armPostRestartPendingCancel(context, fresh)
          outcomes.push({ task_id: fresh.task_id, kind: "deferred", reason: "host_unreachable" })
        }
      } catch (error) {
        log("senpi-task unconfirmed cancel reconnect cleanup failed", {
          taskId: candidate.task_id,
          error: String(error),
        })
      }
    }
  } finally {
    keys.delete(passKey)
  }
  return outcomes
}

function armPostRestartPendingCancel(context: LifecycleContext, record: TaskRecord): void {
  const taskId = record.task_id
  const requestedAtMs = Date.parse(record.cancel_requested?.requested_at ?? "")
  const elapsedMs = Number.isFinite(requestedAtMs) ? Math.max(0, context.now() - requestedAtMs) : 0
  const remainingMs = Math.max(0, CANCEL_UNCONFIRMED_BOUND_MS - elapsedMs)
  const stillActive = (): boolean =>
    !retriesDisposed(context) && reconciliationActive(context) && ownsPendingStop(record, context.store.load(taskId))

  const timers = cleanupsOf(context)
  let cancelTimer: (() => void) | undefined
  const disarm = (): void => {
    if (cancelTimer === undefined) return
    cancelTimer()
    timers.delete(cancelTimer)
    cancelTimer = undefined
  }

  const markUnconfirmed = (reason: string): void => {
    disarm()
    if (!stillActive()) return
    const timestamp = nowIso(context)
    context.store.mutate(taskId, (latest) => {
      if (!ownsPendingStop(record, latest) || latest.cancel_requested === undefined) return latest
      if (latest.cancel_requested.unconfirmed_at !== undefined) return latest
      return {
        ...latest,
        updated_at: timestamp,
        cancel_requested: {
          ...latest.cancel_requested,
          unconfirmed_at: timestamp,
          unconfirmed_reason: reason,
        },
      }
    })
  }

  if (record.cancel_requested?.unconfirmed_at === undefined) {
    if (remainingMs === 0) {
      markUnconfirmed("cancel_bound_expired")
    } else {
      cancelTimer = scheduleCancelBound(context, remainingMs, () => markUnconfirmed("cancel_bound_expired"))
      timers.add(cancelTimer)
    }
  }

  if (context.hostRetry.deferredRetryBackoffMs.length > 0) {
    driveHostSessionCancel(context, record, {
      active: stillActive,
      ended: async () => {
        disarm()
        const latest = context.store.load(taskId)
        if (latest !== null) await finishPendingCancel(context, latest)
      },
      remainingUnconfirmedMs: remainingMs,
      onUnconfirmed: markUnconfirmed,
      settle: () => {
        if (context.store.load(taskId)?.cancel_requested?.unconfirmed_at !== undefined) disarm()
      },
    })
  }
}
