import type { ResidencyState, TaskRecord, TaskStatus, TaskTransition, TaskTransitionResult } from "./types"
import { acceptsStopProof, fenceRun } from "./run-fence"

const terminalStatuses = new Set<TaskStatus>(["completed", "error", "cancelled", "interrupted", "lost"])
const residencyTransitionTypes = new Set<TaskTransition["type"]>([
  "evict",
  "dispose",
  "persist_only",
  "detach_rpc",
  "mark_resident",
])

function transitionStatus(transition: TaskTransition, current: TaskStatus): TaskStatus {
  switch (transition.type) {
    case "start":
      return "running"
    case "pause":
      return "paused"
    case "unpause":
      return "running"
    case "complete":
      return "completed"
    case "fail":
      return "error"
    case "cancel":
      return "cancelled"
    case "interrupt":
      return "interrupted"
    case "lose":
      return "lost"
    case "evict":
    case "dispose":
    case "persist_only":
    case "detach_rpc":
    case "mark_resident":
      return current
    default:
      return assertNever(transition)
  }
}

function transitionResidency(transition: TaskTransition, current: ResidencyState): ResidencyState {
  switch (transition.type) {
    case "evict":
      return "evicted"
    case "dispose":
      return "disposed"
    case "persist_only":
      return "persisted_only"
    case "detach_rpc":
      return "rpc_detached"
    case "mark_resident":
      return "resident"
    case "start":
    case "pause":
    case "unpause":
    case "complete":
    case "fail":
    case "cancel":
    case "interrupt":
    case "lose":
      return current
    default:
      return assertNever(transition)
  }
}

function applyTransitionFields(record: TaskRecord, transition: TaskTransition): TaskRecord {
  switch (transition.type) {
    case "start": {
      const { launch_state: _waiting, ...withoutLaunchState } = record
      return {
        ...withoutLaunchState,
        started_at: transition.timestamp,
        ...(transition.pid === undefined ? {} : { pid: transition.pid }),
        ...(transition.child_session_id === undefined ? {} : { child_session_id: transition.child_session_id }),
      }
    }
    case "complete":
      return { ...record, final_response: transition.final_response, ...runStatsField(transition.run_stats) }
    case "fail": {
      const {
        failure_kind: _failureKind,
        failure_reason: _failureReason,
        launch_state: _waiting,
        ...withoutFailureFacts
      } = record
      return {
        ...withoutFailureFacts,
        error_message: transition.error_message,
        ...(transition.failure_kind === undefined ? {} : { failure_kind: transition.failure_kind }),
        ...(transition.failure_reason === undefined ? {} : { failure_reason: transition.failure_reason }),
        ...(transition.killed === true ? { killed: true } : {}),
        ...runStatsField(transition.run_stats),
      }
    }
    case "lose":
      return { ...record, error_message: transition.error_message }
    case "cancel": {
      const { launch_state: _waiting, ...withoutLaunchState } = record
      return {
        ...withoutLaunchState,
        ...(transition.error_message === undefined ? {} : { error_message: transition.error_message }),
        ...runStatsField(transition.run_stats),
      }
    }
    case "interrupt": {
      const { interrupt_cause: _staleCause, ...withoutCause } = record
      return {
        ...withoutCause,
        ...(transition.error_message === undefined ? {} : { error_message: transition.error_message }),
        ...(transition.final_response === undefined ? {} : { final_response: transition.final_response }),
        ...(transition.interrupt_cause === undefined ? {} : { interrupt_cause: transition.interrupt_cause }),
        ...runStatsField(transition.run_stats),
      }
    }
    case "persist_only": {
      // In-process suspension: the owning engine is gone, so host_pid AND the last child pid are
      // both meaningless. Status, epochs, terminal fields, and run stats ride through untouched.
      const { host_pid: _hostPid, pid: _pid, ...rest } = record
      return rest
    }
    case "detach_rpc": {
      // RPC suspension: only host ownership is gone. The last pid is RETAINED so reconcile can
      // still detect and terminate the orphaned OS process before any replacement spawns.
      const { host_pid: _hostPid, ...rest } = record
      return rest
    }
    case "evict":
    case "dispose":
    case "mark_resident":
    case "pause":
    case "unpause":
      return record
    default:
      return assertNever(transition)
  }
}

export function transitionTaskRecord(record: TaskRecord, transition: TaskTransition): TaskTransitionResult {
  if (
    transition.type === "cancel" &&
    transition.expected_run_epoch !== undefined &&
    fenceRun(record, transition.expected_run_epoch) !== "live"
  ) {
    return {
      applied: false,
      record,
      audit: {
        type: "epoch_mismatch_ignored",
        expected_run_epoch: transition.expected_run_epoch,
        run_epoch: record.notification.run_epoch,
      },
    }
  }
  if (
    transition.type === "cancel" &&
    transition.expected_stop_owner !== undefined &&
    !acceptsStopProof(record, transition.expected_stop_owner)
  ) {
    // The store re-reads the record under lock. Do not log the session paths in the proof.
    return { applied: false, record, audit: { type: "stop_owner_mismatch_ignored" } }
  }
  const nextStatus = transitionStatus(transition, record.status)
  const changesOnlyResidency = residencyTransitionTypes.has(transition.type)
  if (terminalStatuses.has(record.status) && !changesOnlyResidency) {
    return {
      applied: false,
      record,
      audit: {
        type: "late_transition_ignored",
        attempted_status: nextStatus,
        current_status: record.status,
      },
    }
  }

  if (!isStatusTransitionAllowed(record.status, transition, record.launch_state)) {
    return {
      applied: false,
      record,
      audit: {
        type: "invalid_transition_ignored",
        attempted_status: nextStatus,
        current_status: record.status,
      },
    }
  }

  const nextResidency = transitionResidency(transition, record.residency_state)
  const withFields = applyTransitionFields(record, transition)
  const entersTerminal = terminalStatuses.has(nextStatus) && !terminalStatuses.has(record.status)
  const { provisional_exit: _provisionalExit, ...confirmedFields } = withFields
  const nextRecord = {
    ...(entersTerminal || transition.type === "start" ? confirmedFields : withFields),
    status: nextStatus,
    residency_state: nextResidency,
    updated_at: transition.timestamp,
    ...(entersTerminal ? { terminal_at: transition.timestamp } : {}),
  }

  return {
    applied: true,
    record: nextRecord,
    audit: {
      type: "transition_applied",
      status: nextRecord.status,
      residency_state: nextRecord.residency_state,
    },
  }
}

export function markRecordLostForReconciliation(
  record: TaskRecord,
  input: { readonly timestamp: string; readonly error_message: string; readonly updateReason?: boolean },
): TaskTransitionResult {
  const shouldUpdateReason = input.updateReason === true
  if (terminalStatuses.has(record.status) && record.status !== "lost") {
    return {
      applied: false,
      record,
      audit: {
        type: "late_transition_ignored",
        attempted_status: "lost",
        current_status: record.status,
      },
    }
  }

  if (record.status === "lost" && !shouldUpdateReason) {
    return {
      applied: false,
      record,
      audit: {
        type: "late_transition_ignored",
        attempted_status: "lost",
        current_status: record.status,
      },
    }
  }

  const { provisional_exit: _provisionalExit, ...withoutProvisionalExit } = record
  const nextRecord = {
    ...withoutProvisionalExit,
    status: "lost" as const,
    error_message: input.error_message,
    updated_at: input.timestamp,
    ...(terminalStatuses.has(record.status) ? {} : { terminal_at: input.timestamp }),
  }

  return {
    applied: true,
    record: nextRecord,
    audit: {
      type: "transition_applied",
      status: nextRecord.status,
      residency_state: nextRecord.residency_state,
    },
  }
}

function isStatusTransitionAllowed(
  current: TaskStatus,
  transition: TaskTransition,
  launchState?: TaskRecord["launch_state"],
): boolean {
  switch (transition.type) {
    case "start":
      return current === "pending"
    case "pause":
      return current === "running"
    case "unpause":
      return current === "paused"
    case "cancel":
      return current === "running" || current === "pending" || current === "paused"
    case "complete":
    case "interrupt":
      return current === "running"
    case "fail":
      return (
        current === "running" ||
        (current === "pending" &&
          (transition.failure_kind === "suspended_unresumable" || launchState === "waiting_for_host")) ||
        // A paused child its run's Resume could not restore ends here instead of staying paused (#12249).
        (current === "paused" && transition.failure_kind === "session_unavailable")
      )
    case "lose":
      return false
    case "evict":
    case "dispose":
    case "persist_only":
    case "detach_rpc":
    case "mark_resident":
      return true
    default:
      return assertNever(transition)
  }
}

function runStatsField(runStats: TaskRecord["run_stats"]): Pick<TaskRecord, "run_stats"> {
  return runStats === undefined ? {} : { run_stats: runStats }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected task transition: ${JSON.stringify(value)}`)
}
