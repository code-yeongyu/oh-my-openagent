import type { SendManager, SendToolResult } from "./types"
import { toolErrorResult, toolResult } from "./tool-result"
import type { RedispatchOutcome } from "../../steering"

export type SendToolScope = { readonly callerSessionId: string | undefined; readonly allScope: boolean }

// The same sentence on every not-found answer of a call without all_scope, whatever exists.
const OTHER_SESSION_HINT = "A task of another session is reached only with all_scope: true."

export function mapRedispatchOutcome(
  manager: SendManager,
  outcome: RedispatchOutcome,
  scope: SendToolScope,
): SendToolResult {
  switch (outcome.kind) {
    case "redispatched":
      return toolResult(
        `Re-dispatched ${outcome.task_id} onto a fresh live session (run epoch ${outcome.run_epoch}); its persisted prompt is replaying.`,
        {
          kind: "redispatched",
          task_id: outcome.task_id,
          run_epoch: outcome.run_epoch,
        },
      )
    case "invalid_state":
      return toolErrorResult(outcome.reason, {
        kind: "invalid_state",
        task_id: outcome.task_id,
        reason: outcome.reason,
      })
    case "respawn_failed":
      return toolErrorResult(outcome.reason, {
        kind: "respawn_failed",
        task_id: outcome.task_id,
        reason: outcome.reason,
      })
    case "capacity_deferred":
      return toolErrorResult(outcome.reason, {
        kind: "capacity_deferred",
        task_id: outcome.task_id,
        reason: outcome.reason,
      })
    case "not_found":
      return notFound(manager, outcome.reason, scope)
  }
}

export function invalidArguments(reason: string): SendToolResult {
  return toolErrorResult(reason, { kind: "invalid_arguments", reason })
}
export function notFound(manager: SendManager, reason: string, scope: SendToolScope): SendToolResult {
  const known = knownTaskNames(manager, scope.callerSessionId)
  const listText = known.length > 0 ? ` Known tasks in this session: ${known.join(", ")}.` : ""
  const hint = scope.allScope ? "" : ` ${OTHER_SESSION_HINT}`
  return toolErrorResult(`${reason}${listText}${hint}`, { kind: "not_found", reason, known_tasks: known })
}

function knownTaskNames(manager: SendManager, callerSessionId: string | undefined): readonly string[] {
  if (callerSessionId === undefined) return []
  return manager
    .list({ scope: "parent-session", session_id: callerSessionId })
    .map((listed) => listed.record.name ?? listed.record.task_id)
}

export function mapSendOutcome(outcome: Awaited<ReturnType<SendManager["sendToTask"]>>): SendToolResult {
  switch (outcome.kind) {
    case "unresponsive":
      return toolErrorResult(outcome.reason, outcome)
    case "uncertain":
      return toolResult(`${outcome.reason} Effect id: ${outcome.effect_id}`, outcome)
    case "failed":
      return toolErrorResult(`${outcome.reason}: ${outcome.detail}. Action: ${outcome.action}.`, outcome)
    case "admission_refused":
    case "cwd_unavailable":
    case "config_generation_mismatch":
      return toolErrorResult(outcome.reason, outcome)
    case "steered": {
      if (outcome.delivered !== "steer") {
        throw new Error(`task_send invariant violated: expected steer delivery, received ${outcome.delivered}`)
      }
      return toolResult(`Delivered to ${outcome.task_id} as ${outcome.delivered}.`, {
        kind: "steered",
        task_id: outcome.task_id,
        status: outcome.status,
        delivered: outcome.delivered,
      })
    }
    case "revived":
      return toolResult(`Revived ${outcome.task_id} (run epoch ${outcome.run_epoch}).`, {
        kind: "revived",
        task_id: outcome.task_id,
        run_epoch: outcome.run_epoch,
      })
    case "delivery_uncertain":
      return toolResult(`${outcome.reason} ${outcome.suggestion}`, {
        kind: "delivery_uncertain",
        task_id: outcome.task_id,
        run_epoch: outcome.run_epoch,
        reason: outcome.reason,
        suggestion: outcome.suggestion,
      })
    case "capacity_deferred":
      return toolErrorResult(outcome.reason, {
        kind: "capacity_deferred",
        task_id: outcome.task_id,
        reason: outcome.reason,
      })
    case "held":
      return toolResult(
        `Held for ${outcome.task_id}: its run is stopped, and the message is delivered when the run resumes.`,
        {
          kind: "held",
          task_id: outcome.task_id,
          pause_seq: outcome.pause_seq,
          entry_id: outcome.entry_id,
        },
      )
    case "queued":
      return toolResult(`Queued for ${outcome.task_id} at position ${outcome.queue_position}.`, {
        kind: "queued",
        task_id: outcome.task_id,
        queue_position: outcome.queue_position,
      })
    case "not_continuable":
      return toolErrorResult(`${outcome.reason} ${outcome.suggestion}`, {
        kind: "not_continuable",
        task_id: outcome.task_id,
        reason: outcome.reason,
        suggestion: outcome.suggestion,
      })
    case "stale": {
      // task_send never names a run, so only a handle-fenced caller reaches this; keep the tool's result shapes.
      const suggestion = "Fetch the task's current run before sending."
      return toolErrorResult(`${outcome.reason} ${suggestion}`, {
        kind: "not_continuable",
        task_id: outcome.task_id,
        reason: outcome.reason,
        suggestion,
      })
    }
    case "one_shot_agent":
      return toolErrorResult(outcome.message, {
        kind: "one_shot_agent",
        task_id: outcome.task_id,
        agent: outcome.agent,
        message: outcome.message,
      })
    case "not_found":
      return toolErrorResult(outcome.reason, { kind: "not_found", reason: outcome.reason, known_tasks: [] })
  }
}
