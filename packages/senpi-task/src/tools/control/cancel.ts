import type { ToolDefinition } from "@code-yeongyu/senpi"
import { Type } from "typebox"
import type { Static } from "typebox"

import type { TaskStatus } from "../../state"
import { withDroppedSteeringNotice } from "../../state/queued-steering"
import { defaultResolveCallerSessionId } from "./caller-session"
import { renderTaskCancelCall, renderTaskCancelResult } from "./renderers"
import { toolErrorResult, toolResult } from "./tool-result"
import type { CallerSessionResolver, CancelManager, CancelResultDetails, CancelToolResult } from "./types"

export const TaskCancelParams = Type.Object({
  task_id: Type.Optional(
    Type.String({
      description:
        "Task id (st_...) of the child to cancel. Pass task_id or name; when both are given, task_id wins and name is ignored.",
    }),
  ),
  name: Type.Optional(Type.String({ description: "Canonical task name; required if task_id is omitted." })),
  reason: Type.Optional(Type.String({ description: "Optional human-readable reason recorded on the cancelled task." })),
})

export type TaskCancelInput = Static<typeof TaskCancelParams>

const DESCRIPTION = [
  "Cancel a running child task and release its resources; the cancelled status is preserved so task_output can still report the outcome.",
  "Cancel is terminal and NOT resumable. On a child that already finished it is a no-op that reports its unchanged status, except when that child still holds a resident session or queued messages: those are released, reported as kind released.",
  "Use this to end work you no longer need.",
].join(" ")

export type TaskCancelDeps = {
  readonly manager: CancelManager
  readonly resolveCallerSessionId?: CallerSessionResolver
}

export async function runTaskCancel(
  manager: CancelManager,
  params: TaskCancelInput,
  callerSessionId: string | undefined,
): Promise<CancelToolResult> {
  const idOrName = params.task_id ?? params.name
  if (idOrName === undefined) {
    return toolErrorResult("Provide task_id or name to identify the child task.", {
      kind: "invalid_arguments",
      reason: "Provide task_id or name to identify the child task.",
    })
  }

  const outcome = await manager.cancelTask(idOrName, params.reason, { caller: { sessionId: callerSessionId } })
  switch (outcome.kind) {
    case "cancelled": {
      const status = manager.get(outcome.task_id)?.status ?? ("cancelled" satisfies TaskStatus)
      const left = outcome.unproved_child
      const survived = outcome.survived_child
      const notice =
        left !== undefined
          ? ` The process at pid ${left.pid} could not be proved to be this task's child and was left alone; end it yourself if it is yours.`
          : survived !== undefined
            ? ` The process at pid ${survived.pid} survived SIGKILL and may still be running; end it yourself if it is yours.`
            : ""
      return toolResult(
        withDroppedSteeringNotice(
          `Cancelled ${outcome.task_id} (was ${outcome.previous_status}, now ${status}).${notice}`,
          outcome.undelivered_messages ?? 0,
        ),
        {
          kind: "cancelled",
          task_id: outcome.task_id,
          previous_status: outcome.previous_status,
          status,
          ...(outcome.undelivered_messages === undefined ? {} : { undelivered_messages: outcome.undelivered_messages }),
          ...(left === undefined ? {} : { unproved_child: left }),
          ...(survived === undefined ? {} : { survived_child: survived }),
        },
      )
    }
    case "cancel_pending":
      return toolResult(
        withDroppedSteeringNotice(
          `Cancel requested for ${outcome.task_id}, but the task host has not confirmed that the child stopped. The child may still be running. Check task_output for the pending cancel or retry task_cancel.`,
          outcome.undelivered_messages ?? 0,
        ),
        {
          kind: "cancel_pending",
          task_id: outcome.task_id,
          previous_status: outcome.previous_status,
          reason: outcome.reason,
          ...(outcome.undelivered_messages === undefined ? {} : { undelivered_messages: outcome.undelivered_messages }),
        },
      )
    case "noop":
      return toolResult(`${outcome.reason} No change.`, {
        kind: "noop",
        task_id: outcome.task_id,
        status: outcome.status,
        reason: outcome.reason,
      })
    case "released":
      return toolResult(
        withDroppedSteeringNotice(
          `Task ${outcome.task_id} had already finished (${outcome.status}); its retained child or queued continuation is now released. The result stays readable with task_output, and task_send revives it.`,
          outcome.undelivered_messages ?? 0,
        ),
        {
          kind: "released",
          task_id: outcome.task_id,
          status: outcome.status,
          ...(outcome.undelivered_messages === undefined ? {} : { undelivered_messages: outcome.undelivered_messages }),
        },
      )
    case "stale":
      // task_cancel never names a run, so only a handle-fenced caller reaches this; keep the tool's result shapes.
      return toolErrorResult(`${outcome.reason} No change.`, {
        kind: "noop",
        task_id: outcome.task_id,
        status: outcome.status,
        reason: outcome.reason,
      })
    case "not_found":
      return toolErrorResult(outcome.reason, { kind: "not_found", reason: outcome.reason })
  }
}

export function createTaskCancelTool(
  deps: TaskCancelDeps,
): ToolDefinition<typeof TaskCancelParams, CancelResultDetails> {
  const resolveCaller = deps.resolveCallerSessionId ?? defaultResolveCallerSessionId
  return {
    name: "task_cancel",
    label: "Task Cancel",
    description: DESCRIPTION,
    // Rarely used: searchable and activated by name on first call (#11454).
    exposure: "search",
    allowLazyActivation: true,
    searchKeywords: ["cancel child", "stop task", "abort subagent"],
    parameters: TaskCancelParams,
    execute: (_toolCallId, params, _signal, _onUpdate, ctx) => runTaskCancel(deps.manager, params, resolveCaller(ctx)),
    renderCall: (args, theme) => renderTaskCancelCall(args, theme),
    renderResult: (result, options, theme) => renderTaskCancelResult(result, options, theme),
  }
}
