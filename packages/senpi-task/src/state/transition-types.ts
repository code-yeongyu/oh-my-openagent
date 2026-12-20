import type { TaskStartFailureTransition } from "./start-failure"
import type { TaskInterruptCause, TaskRecord } from "./record-types"
import type { TaskRunStats } from "./run-stats-types"
import type { HostSessionIdentity, ResidencyState, RunnerKind, TaskStatus } from "./types"

export type TaskTransition =
  | { readonly type: "pause" | "unpause"; readonly timestamp: string }
  | {
      readonly type: "start"
      readonly timestamp: string
      readonly pid?: number
      readonly child_session_id?: string
      readonly runner_kind?: RunnerKind
      readonly host_session?: HostSessionIdentity
    }
  | {
      readonly type: "complete"
      readonly timestamp: string
      readonly final_response: string
      readonly run_stats?: TaskRunStats
    }
  | TaskStartFailureTransition<TaskRunStats>
  | {
      readonly type: "cancel"
      readonly timestamp: string
      readonly error_message?: string
      readonly run_stats?: TaskRunStats
      // Cancel only the run a handle minted at this epoch names (fenceRun); never a successor run.
      readonly expected_run_epoch?: number
      // A confirmed host stop belongs to one exact owner, even within that run.
      readonly expected_stop_owner?: string
    }
  | {
      readonly type: "interrupt"
      readonly timestamp: string
      readonly error_message?: string
      // The partial answer a foreign user abort preserved (F10a); absent when the run had none.
      readonly final_response?: string
      readonly run_stats?: TaskRunStats
      /** Set only for an interrupt the parent did not request (it then notifies the parent). */
      readonly interrupt_cause?: TaskInterruptCause
    }
  | {
      readonly type: "lose"
      readonly timestamp: string
      readonly error_message: string
    }
  | {
      readonly type: "evict" | "dispose" | "persist_only" | "detach_rpc" | "mark_resident"
      readonly timestamp: string
    }

export type TaskTransitionAudit =
  | { readonly type: "stop_owner_mismatch_ignored" }
  | {
      readonly type: "transition_applied"
      readonly status: TaskStatus
      readonly residency_state: ResidencyState
    }
  | {
      readonly type: "late_transition_ignored"
      readonly attempted_status: TaskStatus
      readonly current_status: TaskStatus
    }
  | {
      readonly type: "invalid_transition_ignored"
      readonly attempted_status: TaskStatus
      readonly current_status: TaskStatus
    }
  | {
      readonly type: "epoch_mismatch_ignored"
      readonly expected_run_epoch: number
      readonly run_epoch: number
    }

export type TaskTransitionResult = {
  readonly applied: boolean
  readonly record: TaskRecord
  readonly audit: TaskTransitionAudit
}
