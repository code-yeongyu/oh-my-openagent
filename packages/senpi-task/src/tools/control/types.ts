import type { AgentToolResult } from "@code-yeongyu/senpi"

import type { ToolExecutionResult } from "./tool-result"

import type { TaskManager } from "../../manager"
import type { TaskStatus } from "../../state"
import type { ColdRevivalFailureCode } from "../../lifecycle/port"
import type { SenpiShutdownErrorCode } from "../../team"
import type { TeamSendDetails } from "../team/messaging"

// The minimal read of the harness context the control tools need to name the calling session. The
// W1-V scope guard is fail-open without a caller id, so the tool layer resolves and passes it on
// every steering/list call. ExtensionContext satisfies this structurally.
export type SessionIdCarrier = {
  readonly sessionManager: { getSessionId(): string }
}

export type CallerSessionResolver = (ctx: SessionIdCarrier) => string | undefined

// The engine surface each tool drives. Tools NEVER touch the store directly (W1-V seam obligation 2):
// every mutation goes through these public manager APIs.
export type SendManager = Pick<TaskManager, "sendToTask" | "list" | "redispatchTask"> & Partial<Pick<TaskManager, "get">>
export type CancelManager = Pick<TaskManager, "cancelTask" | "get">

export type ControlWorkerLabel = { readonly nickname?: string; readonly name?: string }

export type SendResultDetails = ControlWorkerLabel & (
  | { readonly kind: "unresponsive"; readonly task_id: string; readonly retryable: true; readonly reason: string }
  | { readonly kind: "uncertain"; readonly task_id: string; readonly effect_id: string; readonly reason: string }
  | {
      readonly kind: "failed"
      readonly task_id: string
      readonly effect_id: string
      readonly reason: string
      readonly detail: string
      readonly action: string
    }
  | { readonly kind: ColdRevivalFailureCode; readonly task_id: string; readonly reason: string }
  | { readonly kind: "steered"; readonly task_id: string; readonly status: TaskStatus; readonly delivered: "steer" }
  | { readonly kind: "revived"; readonly task_id: string; readonly run_epoch: number }
  | {
      readonly kind: "delivery_uncertain"
      readonly task_id: string
      readonly run_epoch: number
      readonly reason: string
      readonly suggestion: string
    }
  | { readonly kind: "capacity_deferred"; readonly task_id: string; readonly reason: string }
  | { readonly kind: "queued"; readonly task_id: string; readonly queue_position: number }
  | { readonly kind: "held"; readonly task_id: string; readonly pause_seq: number; readonly entry_id: string }
  | { readonly kind: "redispatched"; readonly task_id: string; readonly run_epoch: number }
  | { readonly kind: "invalid_state"; readonly task_id: string; readonly reason: string }
  | { readonly kind: "respawn_failed"; readonly task_id: string; readonly reason: string }
  | { readonly kind: "not_continuable"; readonly task_id: string; readonly reason: string; readonly suggestion: string }
  | { readonly kind: "one_shot_agent"; readonly task_id: string; readonly agent: string; readonly message: string }
  | {
      readonly kind: "scope_denied"
      readonly task_id: string
      readonly owning_session_id: string
      readonly reason: string
    }
  | { readonly kind: "not_found"; readonly reason: string; readonly known_tasks: readonly string[] }
  | { readonly kind: "invalid_arguments"; readonly reason: string }
  | { readonly kind: "delivering"; readonly to: string; readonly task_id?: string; readonly reason: "host_slow" | "aborted" }
  | { readonly kind: "aborted"; readonly to: string }
  | { readonly kind: "send_failed"; readonly to: string; readonly task_id?: string; readonly reason: string }
  | { readonly kind: "team_message"; readonly team: TeamSendDetails }
  | { readonly kind: "shutdown_requested"; readonly team_run_id: string; readonly member: string }
  | {
      readonly kind: "shutdown_responded"
      readonly team_run_id: string
      readonly member: string
      readonly approved: boolean
    }
  | {
      readonly kind: "shutdown_failed"
      readonly operation: "request" | "approve" | "reject"
      readonly team_run_id: string
      readonly member: string
      readonly code: SenpiShutdownErrorCode | "team_state_missing"
      readonly reason: string
    })

export type CancelResultDetails = ControlWorkerLabel & (
  | {
      readonly kind: "cancelled"
      readonly task_id: string
      readonly previous_status: TaskStatus
      readonly status: TaskStatus
      readonly undelivered_messages?: number
    }
  | {
      readonly kind: "cancel_pending"
      readonly task_id: string
      readonly previous_status: TaskStatus
      readonly reason: string
      readonly undelivered_messages?: number
    }
  | { readonly kind: "noop"; readonly task_id: string; readonly status: TaskStatus; readonly reason: string }
  | {
      readonly kind: "released"
      readonly task_id: string
      readonly status: TaskStatus
      readonly undelivered_messages?: number
    }
  | { readonly kind: "not_found"; readonly reason: string }
  | { readonly kind: "invalid_arguments"; readonly reason: string })

export type SendToolResult = ToolExecutionResult<SendResultDetails>
export type CancelToolResult = AgentToolResult<CancelResultDetails>
