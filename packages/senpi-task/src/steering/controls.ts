import { log } from "@oh-my-opencode/utils"
import { isHostSessionRecord } from "../lifecycle/host-session"
import { defaultTeardownStepDeadline, withinTeardownBudget } from "../lifecycle/teardown-budget"
import type { ManagedChildHandle } from "../manager/child-handle"
import type { TaskRecord } from "../state"
import { createHostSessionCancel } from "./host-session-cancel"
import { runMoved, staleCancel } from "./stale-run"
import { withDroppedSteeringNotice } from "../state/queued-steering"
import type { CancelOptions, CancelOutcome, InterruptOptions, InterruptOutcome, SteeringPort } from "./types"

export const CANCEL_PENDING_REASON = "cancel requested, child unreachable"

export function createSteeringControls(
  port: SteeringPort,
  resolve: (idOrName: string, caller?: CancelOptions["caller"]) => TaskRecord | undefined,
  clearPersistedQueue: (taskId: string) => void,
) {
  const nowIso = (): string => new Date(port.now()).toISOString()
  const cancelHostSession = createHostSessionCancel({ port, clearPersistedQueue, cancelPending })

  // A child that never answers its abort must not hold the cancel or interrupt forever (omo#9791): past the
  // budget the caller moves on, and for a cancel the destruction that follows terminates the child (SIGKILL
  // escalation for a process child) and waits for its exit.
  function boundedAbort(handle: ManagedChildHandle, taskId: string): Promise<void> {
    return withinTeardownBudget(
      port.abortDeadline ?? defaultTeardownStepDeadline,
      { taskId, pid: handle.pid },
      "abort",
      () => handle.abort(),
    )
  }

  async function interruptTask(idOrName: string, options?: InterruptOptions): Promise<InterruptOutcome> {
    const record = resolve(idOrName, options?.caller)
    if (record === undefined) return { kind: "not_found", reason: `No task found for "${idOrName}".` }
    if (record.status !== "running") {
      return {
        kind: "noop",
        task_id: record.task_id,
        status: record.status,
        reason: `Task ${record.task_id} is ${record.status}, not running.`,
      }
    }
    // An accepted cancel owns this run's ending: an interrupt cannot turn it into a resumable stop.
    if (record.cancel_requested !== undefined) {
      return {
        kind: "noop",
        task_id: record.task_id,
        status: record.status,
        reason: `Task ${record.task_id} has a pending cancel; it ends cancelled.`,
      }
    }
    // Transition BEFORE abort so steering is the single terminal writer: abort settles the launch
    // outcome tracker, whose late complete/cancel transition is then rejected by terminal idempotence.
    const result = port.store.transition(record.task_id, { type: "interrupt", timestamp: nowIso() })
    if (!result.applied) {
      return {
        kind: "noop",
        task_id: record.task_id,
        status: result.record.status,
        reason: `Task ${record.task_id} could not be interrupted from running.`,
      }
    }
    const handle = port.liveHandle(record.task_id)
    if (handle !== undefined) await boundedAbort(handle, record.task_id)
    const partial = handle?.lastAssistantText()
    if (partial !== undefined && partial.length > 0) {
      port.store.replace({ ...result.record, final_response: partial })
    }
    port.store.appendEvent(record.task_id, { type: "interrupted", payload: { previous_status: "running" } })
    return { kind: "interrupted", task_id: record.task_id, previous_status: "running" }
  }

  async function cancelTask(idOrName: string, reason?: string, options?: CancelOptions): Promise<CancelOutcome> {
    const record = resolve(idOrName, options?.caller)
    if (record === undefined) return { kind: "not_found", reason: `No task found for "${idOrName}".` }
    const expected = options?.expectedRunEpoch
    if (runMoved(record, expected)) return staleCancel(record)
    const errorMessage = withDroppedSteeringNotice(reason, record.pending_steering?.length ?? 0)
    // The fence is re-checked inside the record lock by the cancel transition itself.
    const fenced = expected === undefined ? {} : { expected_run_epoch: expected }
    if (record.status === "pending") {
      const result = port.store.transition(record.task_id, {
        type: "cancel",
        timestamp: nowIso(),
        ...(errorMessage !== undefined ? { error_message: errorMessage } : {}),
        ...fenced,
      })
      if (!result.applied) {
        if (runMoved(result.record, expected)) return staleCancel(result.record)
        return {
          kind: "noop",
          task_id: record.task_id,
          status: result.record.status,
          reason: `Task ${record.task_id} could not be cancelled from pending.`,
        }
      }
      port.dequeuePending(record.task_id)
      clearPersistedQueue(record.task_id)
      port.store.appendEvent(record.task_id, {
        type: "cancelled",
        payload: { previous_status: "pending", ...(reason !== undefined ? { reason } : {}) },
      })
      await port.destruction.destroyResidentTask(record.task_id, "cancel")
      return {
        kind: "cancelled",
        task_id: record.task_id,
        previous_status: "pending",
        ...((record.pending_steering?.length ?? 0) > 0
          ? { undelivered_messages: record.pending_steering?.length }
          : {}),
      }
    }
    if (record.status !== "running" && record.status !== "paused") {
      // A finished child can still hold its process or session (omo#9785); cancel is the way to release it.
      const undelivered = options?.abort === "skip" ? 0 : (record.pending_steering?.length ?? 0)
      if (undelivered > 0) clearPersistedQueue(record.task_id)
      const released =
        options?.abort !== "skip" &&
        record.residency_state === "resident" &&
        (await port.destruction.parkTerminalResident?.(record.task_id)) === true
      if (released || undelivered > 0) {
        return {
          kind: "released",
          task_id: record.task_id,
          status: record.status,
          ...(undelivered > 0 ? { undelivered_messages: undelivered } : {}),
        }
      }
      const reasonText =
        record.status === "cancelled"
          ? `Task ${record.task_id} is already cancelled.`
          : `Task ${record.task_id} is ${record.status}, not running.`
      return { kind: "noop", task_id: record.task_id, status: record.status, reason: reasonText }
    }
    const reachable = port.liveHandle(record.task_id)
    const deferred =
      options?.abort !== "skip" &&
      reachable?.transportRecovering?.() === true &&
      reachable.stopWhenReachable !== undefined
    if (isHostSessionRecord(record) || deferred) return cancelHostSession(record, reachable, reason)
    // Transition BEFORE abort so this cancel is the single terminal write; the tracker's later
    // complete/cancel transition (settled by abort) is rejected by terminal idempotence.
    const runStats = port.runStatsSnapshot(record.task_id)
    const result = port.store.transition(record.task_id, {
      type: "cancel",
      timestamp: nowIso(),
      ...(errorMessage !== undefined ? { error_message: errorMessage } : {}),
      ...(runStats !== undefined ? { run_stats: runStats } : {}),
      ...fenced,
    })
    if (!result.applied) {
      if (runMoved(result.record, expected)) return staleCancel(result.record)
      return {
        kind: "noop",
        task_id: record.task_id,
        status: result.record.status,
        reason: `Task ${record.task_id} could not be cancelled from running.`,
      }
    }
    clearPersistedQueue(record.task_id)
    const handle = port.liveHandle(record.task_id)
    // From here no transport recovery may bring the child back: a host that crashes before the stop
    // lands is reached again only to end the session (omo#9403).
    handle?.markStopping?.()
    // An exited RPC child's abort rejection must not skip destruction and leak residency.
    if (handle !== undefined && options?.abort !== "skip") {
      try {
        await boundedAbort(handle, record.task_id)
      } catch (error) {
        log("senpi-task steering cancel abort rejected", {
          taskId: record.task_id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    port.store.appendEvent(record.task_id, {
      type: "cancelled",
      payload: { previous_status: record.status, ...(reason !== undefined ? { reason } : {}) },
    })
    // The child is torn down inside this call, whatever its turn is doing (omo#15191): the lifecycle,
    // the sole destruction writer, terminates a process child and aborts then disposes an in-process one.
    const stop = await port.destruction.destroyResidentTask(record.task_id, "cancel")
    const fresh = port.store.load(record.task_id)
    const prefix = handle === undefined && record.child_start !== undefined
    const leftPid = prefix && fresh?.pid !== undefined && !isHostSessionRecord(fresh) ? fresh.pid : undefined
    return {
      kind: "cancelled",
      task_id: record.task_id,
      previous_status: record.status,
      ...(leftPid === undefined || stop === undefined || stop === "ended"
        ? {}
        : stop === "unreadable"
          ? { unproved_child: { pid: leftPid, reason: "left alone: child identity not provable" } }
          : { survived_child: { pid: leftPid, reason: "survived SIGKILL" } }),
      ...((record.pending_steering?.length ?? 0) > 0 ? { undelivered_messages: record.pending_steering?.length } : {}),
    }
  }

  function cancelPending(record: TaskRecord, reason: string = CANCEL_PENDING_REASON): CancelOutcome {
    return {
      kind: "cancel_pending",
      task_id: record.task_id,
      previous_status: record.status,
      reason,
      ...((record.pending_steering?.length ?? 0) > 0 ? { undelivered_messages: record.pending_steering?.length } : {}),
    }
  }

  return { interruptTask, cancelTask }
}
