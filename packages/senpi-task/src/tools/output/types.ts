import type { AgentToolResult } from "@code-yeongyu/senpi"
import type { IsolationDetails } from "../../isolation/details"

import type { TaskManager } from "../../manager"
import type {
  StartQueued,
  EffectiveModelRecord,
  LaunchState,
  ResolvedModelRecord,
  ResidencyState,
  TaskRunStats,
  TaskStatus,
  AwaitingInputReason,
} from "../../state"
import type { CancelPresentationState } from "../../state/cancel-presentation"
import type { CallerSessionResolver } from "../control"

export type OutputManager = Pick<TaskManager, "get" | "list" | "concurrency">

export type TranscriptEntry =
  | { readonly kind: "assistant"; readonly text: string }
  | { readonly kind: "tool"; readonly tool: string; readonly is_error: boolean }
  | { readonly kind: "error"; readonly message: string }

export type TranscriptSource = "event-log" | "session-jsonl" | "none"

export type TranscriptReadResult = {
  readonly entries: readonly TranscriptEntry[]
  readonly source: TranscriptSource
  readonly truncated?: boolean
}

export type TranscriptReader = (input: { readonly taskId: string; readonly stateDir: string }) => TranscriptReadResult

export type LostBreadcrumbs = {
  readonly explanation: string
  readonly session_dir: string
  readonly pid?: number
}

export type AwaitingInputDetails = {
  readonly reason: AwaitingInputReason
  readonly explanation: string
}

export type SuspendedDetails = {
  readonly explanation: string
}

export type TaskSnapshot = {
  readonly task_id: string
  readonly lease?: "held" | "parked"
  readonly name?: string
  readonly description?: string
  readonly task_summary?: string
  readonly status: TaskStatus
  readonly residency_state: ResidencyState
  readonly suspended?: SuspendedDetails
  // A reattach flagged the resumed session as unable to continue on its own (senpi#3266):
  // "resumed, waiting for input" names why and the one-step actions.
  readonly awaiting_input?: AwaitingInputDetails
  // Present while a process child has a concurrency slot and awaits host session open confirmation (#17620).
  readonly launch_state?: LaunchState
  // A cancel waits for this child's lost connection; it may still be running on its host.
  readonly cancel_state?: CancelPresentationState
  readonly stop?: string
  // The child has not launched yet: its start-time fallback model is waiting for a lane slot.
  readonly start_queued?: StartQueued
  readonly execution_mode: string
  readonly model: string
  readonly resolved_model?: ResolvedModelRecord
  readonly effective_model?: EffectiveModelRecord
  readonly agent_type?: string
  readonly category?: string
  readonly parent_session_id: string
  readonly root_session_id: string
  readonly age_ms: number
  readonly pid?: number
  readonly child_session_id?: string
  readonly last_seen_at?: string
  readonly host_liveness?: import("../../state/host-liveness").HostLivenessStatus
  readonly final_response?: string
  readonly error_message?: string
  readonly run_stats?: TaskRunStats
  readonly isolation?: IsolationDetails
  readonly lost?: LostBreadcrumbs
}

export type TaskOutputDetails =
  | { readonly kind: "status"; readonly snapshot: TaskSnapshot }
  | {
      readonly kind: "no_progress"
      readonly task_id: string
      readonly status: TaskStatus
      readonly reason: string
    }
  | {
      readonly kind: "transcript"
      readonly mode: "tail" | "full"
      readonly source: TranscriptSource
      readonly transcript: string
      readonly truncated: boolean
      readonly snapshot: TaskSnapshot
    }
  | { readonly kind: "not_found"; readonly reason: string; readonly known_tasks: readonly string[] }
  | { readonly kind: "invalid_arguments"; readonly reason: string }

export type TaskOutputDeps = {
  readonly manager: OutputManager
  readonly stateDir: string
  // Session-level notices about HOW children run - today the shared task daemon's loud, deduped
  // fallback reasons (`host_unavailable:<reason>`). Read on every status view so the parent learns
  // why its children are not daemon sessions without digging through logs.
  readonly notices?: () => readonly string[]
  readonly transcriptReader?: TranscriptReader
  readonly resolveCallerSessionId?: CallerSessionResolver
  readonly now?: () => number
}

export type TaskOutputToolResult = AgentToolResult<TaskOutputDetails>
