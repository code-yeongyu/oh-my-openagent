import { isolationDetails, type IsolationDetails } from "../../isolation/details"
import type { ExecutionMode, StartResult } from "../../manager"
import type { ToolProgressDetails } from "../../progress"
import type { TaskRecord } from "../../state"
import { cancelPresentation, launchPresentation } from "../../state/cancel-presentation"
import type { TaskToolParamsStatic } from "./params"
import type { TaskHandleDetails, TaskSkillSummary, TaskToolDetails, TaskToolMode } from "./types"

export type SingleSpawnParams = Omit<TaskToolParamsStatic, "prompt" | "tasks"> & { readonly prompt: string }

export function recordSummary(record: TaskRecord, includeLifecycle?: boolean) {
  const cancel = cancelPresentation(record)
  const launch = launchPresentation(record)
  return {
    task_id: record.task_id,
    status: record.status,
    ...(launch === undefined ? {} : { launch_state: launch.state }),
    ...(cancel === undefined
      ? {}
      : {
          cancel_state: cancel.state,
          ...(cancel.warning === undefined ? {} : { cancel_warning: cancel.warning }),
        }),
    task_summary: record.task_summary,
    name: record.name,
    category: record.category,
    execution_mode: record.execution_mode,
    model: record.model,
    run_stats: record.run_stats,
    ...(record.effective_model === undefined ? {} : { effective_model: record.effective_model }),
    failure_kind: record.failure_kind,
    failure_reason: record.failure_reason,
    ...(includeLifecycle && {
      description: record.description,
      agent_type: record.agent_type,
      residency_state: record.residency_state,
      depth: record.depth,
      created_at: record.created_at,
      updated_at: record.updated_at,
    }),
  }
}

export function recordDetails(
  record: TaskRecord,
  mode: TaskToolMode,
): Omit<TaskToolDetails, "isolation"> & TaskHandleDetails & { readonly isolation?: IsolationDetails } {
  const isolation = isolationDetails(record)
  return {
    ...recordSummary(record),
    run_epoch: record.notification.run_epoch,
    mode,
    subagent_type: record.agent_type,
    resolved_model: record.resolved_model,
    fallback_attempts: record.fallback_attempts,
    run_in_background: false,
    ...(isolation === undefined ? {} : { isolation }),
  }
}

export function startedDetails(
  started: Extract<StartResult, { kind: "started" }>,
  params: SingleSpawnParams,
  executionMode: ExecutionMode,
  skills?: TaskSkillSummary,
): TaskToolDetails {
  return {
    task_id: started.task_id,
    ...(started.run_epoch === undefined ? {} : { run_epoch: started.run_epoch }),
    status: started.status,
    mode: "spawn",
    task_summary: params.task_summary,
    name: started.name,
    category: params.category,
    subagent_type: params.subagent_type,
    execution_mode: executionMode,
    model: params.model,
    resolved_model: started.resolved_model,
    ...(started.route === undefined ? {} : { route: started.route }),
    effective_model: started.effective_model,
    run_in_background: params.run_in_background === true,
    queue_position: started.queue_position,
    ...(started.isolation === undefined ? {} : { isolation: started.isolation }),
    ...(skills === undefined ? {} : { skills }),
  }
}

// The start report holds the launched spawn facts only when the launch settled inside the manager's
// report window (#10042). A progress partial reads them from the live record instead, so what it
// reports never depends on how fast the launch settled (#11691).
export function withLiveSpawnFacts<T extends Extract<StartResult, { kind: "started" }>>(
  started: T,
  record: TaskRecord | undefined,
): T {
  if (record === undefined) return started
  return {
    ...started,
    run_epoch: record.notification.run_epoch,
    ...(record.resolved_model === undefined ? {} : { resolved_model: record.resolved_model }),
    ...(record.effective_model === undefined ? {} : { effective_model: record.effective_model }),
  }
}

export function partialDetails(
  started: Extract<StartResult, { kind: "started" }>,
  params: SingleSpawnParams,
  executionMode: ExecutionMode,
  progress: ToolProgressDetails,
  skills?: TaskSkillSummary,
): TaskToolDetails & ToolProgressDetails {
  return { ...startedDetails(started, params, executionMode, skills), ...progress }
}
