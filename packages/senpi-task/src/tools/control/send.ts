import type { defineTool, ToolDefinition } from "@code-yeongyu/senpi"
import { log } from "@oh-my-opencode/utils"
import type { TSchema } from "typebox"

import { settledWithin } from "../../manager/settled-within"
import { taskReferenceLabel } from "../../manager/task-target"
import { redispatchNotFound, sendNotFound, type ObserveSendTarget, type SendTargetIdentity } from "../../steering"
import { runTeamSend } from "../team/messaging"
import type { TeamToolsService } from "../team/types"
import { defaultResolveCallerSessionId } from "./caller-session"
import { renderMemberScopedTaskSendCall, renderTaskSendCall, renderTaskSendResult } from "./renderers"
import { invalidArguments, mapRedispatchOutcome, mapSendOutcome, notFound } from "./send-results"
import { isStructuredMessage, MemberScopedTaskSendParams, TaskSendParams } from "./send-schema"
import type { MemberScopedTaskSendInput, TaskSendInput } from "./send-schema"
import { resolveSendTeamRunId, routeStructuredMessage } from "./send-shutdown"
import type { TaskSendTeamRouting } from "./send-shutdown"
export type { DefaultTeamRunIdResolution } from "./send-shutdown"
import { toolErrorResult, toolResult } from "./tool-result"
import type { CallerSessionResolver, SendManager, SendResultDetails, SendToolResult } from "./types"
export { MemberScopedTaskSendParams, TaskSendParams } from "./send-schema"
export type { MemberScopedTaskSendInput, TaskSendInput } from "./send-schema"
export type { TaskSendTeamRouting } from "./send-shutdown"

const DESCRIPTION = [
  "Send a message to a child task ID, name, or session-local nickname, or to a team member.",
  "Plain-text messages steer a running child immediately when nothing is ahead of them; while earlier messages are queued or draining, or the child is still launching, suspended or unresponsive, the message is queued and delivered in order.",
  "A plain-text message to a parked in-process or detached RPC child with a transcript and recorded launch spec resumes that session after eligible finished runs. Killed, cancelled, and lost children never revive; unfinished parked children automatically resume or end within the recovery budget.",
  "redispatch:true (no message) re-dispatches a task flagged 'resumed, waiting for input' onto a fresh live session, replaying its persisted prompt; the old dead session is abandoned.",
  "message is required (except with redispatch:true) and accepts a plain string or a structured shutdown object {type:'shutdown_request'} or {type:'shutdown_response', approve, reason?}; structured messages are lead-only and need team_run_id (defaults to your single owned team).",
  "To retire a member: send {type:'shutdown_request'}, then after it wraps up {type:'shutdown_response', approve:true}.",
  "Addressing: a child task id/name goes to the live session; a team member name goes to the durable mailbox; '*' broadcasts to every member (lead-only). Messages to team members and '*' are capped by the team payload limit (default 32 KB; split larger payloads or send a file path); messages to a child task have no such cap.",
  "Cross-session: a child owned by another session is not found unless you pass all_scope=true.",
  "Team messages always steer into the recipient's running turn.",
  "One-shot agents (plan-reviewer) always refuse task_send in every state; spawn a new plan-reviewer instead.",
].join(" ")

const MEMBER_SCOPED_DESCRIPTION = [
  "Send a durable message to another team member or the team lead.",
  "Team messages always steer into the recipient's running turn.",
].join(" ")

export type LateSendDelivery = {
  readonly cause: "host_slow" | "aborted"
  readonly callerSessionId: string | undefined
}

export type LateSendOutcome = (result: SendToolResult, delivery: LateSendDelivery) => void

export type TaskSendDeps = {
  readonly manager: SendManager
  readonly teamRouting?: TaskSendTeamRouting
  readonly resolveCallerSessionId?: CallerSessionResolver
  readonly deliverLateOutcome?: LateSendOutcome
}

export type TaskSendRunOptions = {
  readonly signal?: AbortSignal
  readonly deliverLateOutcome?: LateSendOutcome
}

// A steer to a live child is acknowledged well inside this window; a revive that has to wait on a busy
// task host is not, and must not hold the caller's turn for the host's admission budget (#10042). The
// window applies only where a late outcome has somewhere to go; every caller can still abort the wait.
const SEND_REPORT_WINDOW_MS = 1_000

export async function runTaskSend(
  manager: SendManager,
  params: TaskSendInput,
  callerSessionId: string | undefined,
  teamRouting?: TaskSendTeamRouting,
  options: TaskSendRunOptions = {},
): Promise<SendToolResult> {
  if (options.signal?.aborted === true) {
    return toolResult(`Not sent to ${params.to}: the turn was aborted before the message went out.`, {
      kind: "aborted",
      to: params.to,
    })
  }
  const deliver = options.deliverLateOutcome
  let worker: SendTargetIdentity | undefined
  const observeTarget: ObserveSendTarget | undefined = deliver !== undefined || options.signal !== undefined
    ? (target) => { worker = target }
    : undefined
  const sending = sendNow(manager, params, callerSessionId, teamRouting, observeTarget)
  const reported = await settledWithin(
    sending,
    deliver === undefined ? Number.POSITIVE_INFINITY : SEND_REPORT_WINDOW_MS,
    options.signal,
  )
  if (reported.settled) return reported.value
  const cause = reported.cause === "aborted" ? "aborted" : "host_slow"
  sending.then(
    (result) => {
      if (deliver !== undefined) deliver(result, { cause, callerSessionId })
      else
        log("senpi-task task_send outcome after the caller stopped waiting", { to: params.to, details: result.details })
    },
    (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error)
      log("senpi-task task_send failed after the caller stopped waiting", { to: params.to, reason })
      deliver?.(
        toolErrorResult(`task_send to ${sendTargetLabel(params.to, worker)} failed: ${reason}`, {
          kind: "send_failed", to: params.to, reason, ...sendTargetDetails(worker),
        }),
        { cause, callerSessionId },
      )
    },
  )
  const lead =
    cause === "aborted"
      ? "The turn was aborted while the message was being delivered"
      : "The task host is slow to answer"
  const follow = deliver === undefined ? "check task_output for the result" : "the outcome arrives as a notification"
  return toolResult(`${lead}; delivery to ${sendTargetLabel(params.to, worker)} continues in the background and ${follow}. Do not resend it.`, {
    kind: "delivering",
    to: params.to,
    reason: cause,
    ...sendTargetDetails(worker),
  })
}

function sendTargetLabel(to: string, worker: SendTargetIdentity | undefined): string {
  return worker?.nickname === undefined ? to : taskReferenceLabel(worker.task_id, worker.nickname)
}

function sendTargetDetails(worker: SendTargetIdentity | undefined) {
  return worker?.nickname === undefined ? {} : {
    task_id: worker.task_id,
    nickname: worker.nickname,
    ...(worker.name === undefined ? {} : { name: worker.name }),
  }
}

async function sendNow(
  manager: SendManager,
  params: TaskSendInput,
  callerSessionId: string | undefined,
  teamRouting: TaskSendTeamRouting | undefined,
  onResolvedTarget: ObserveSendTarget | undefined,
): Promise<SendToolResult> {
  const validation = validateParams(params)
  if (validation !== undefined) return validation
  const scope = { callerSessionId, allScope: params.all_scope === true }
  // A call without a caller session reaches a task only with all_scope.
  const resolvable = callerSessionId !== undefined || scope.allScope

  if (params.redispatch === true) {
    if (manager.redispatchTask === undefined) return invalidArguments("this manager does not support redispatch")
    const outcome = resolvable
      ? onResolvedTarget === undefined
        ? await manager.redispatchTask(params.to, callerSessionId, scope.allScope)
        : await manager.redispatchTask(params.to, callerSessionId, scope.allScope, onResolvedTarget)
      : redispatchNotFound(params.to)
    return withResolvedWorker(manager, mapRedispatchOutcome(manager, outcome, scope))
  }

  if (typeof params.message === "string") {
    const input = {
      idOrName: params.to,
      message: params.message,
      deliverAs: "steer" as const,
      ...(onResolvedTarget === undefined ? {} : { onResolvedTarget }),
      ...(callerSessionId !== undefined ? { callerSessionId } : {}),
      ...(params.all_scope === true ? { allScope: true } : {}),
    }
    const outcome = resolvable
      ? await manager.sendToTask(teamRouting === undefined ? input : { ...input, canonicalOnly: true })
      : sendNotFound(params.to)

    if (outcome.kind !== "not_found") return withResolvedWorker(manager, mapSendOutcome(outcome))
    if (teamRouting === undefined) return notFound(manager, outcome.reason, scope)

    const resolution = await resolveSendTeamRunId(params, teamRouting)
    const sendAlias = async (): Promise<SendToolResult | undefined> => {
      if (callerSessionId === undefined) return undefined
      const alias = await manager.sendToTask(input)
      return alias.kind === "not_found" ? undefined : withResolvedWorker(manager, mapSendOutcome(alias))
    }
    if (resolution.kind === "none")
      return (await sendAlias()) ?? notFound(manager, outcome.reason, scope)
    if (resolution.kind === "error") return invalidArguments(resolution.reason)

    const teamResult = await runTeamSend(teamRouting.service, resolution.teamRunId, teamRouting.from, {
      to: params.to,
      body: params.message,
      ...(params.summary !== undefined ? { summary: params.summary } : {}),
    })
    // This refusal happens before enqueue. A selected team or any other outcome is final.
    if (teamResult.details.kind === "invalid_recipient" && params.team_run_id === undefined && teamRouting.teamRunId === undefined) {
      const alias = await sendAlias()
      if (alias !== undefined) return alias
    }
    const wrapped: SendToolResult = toolResult(firstText(teamResult), {
      kind: "team_message",
      team: teamResult.details,
    })
    return teamResult.isError === true ? { ...wrapped, isError: true } : wrapped
  }

  if (params.message !== undefined) return routeStructuredMessage(params.to, params.message, params, teamRouting)

  return invalidArguments("message is required")
}

function withResolvedWorker(manager: SendManager, result: SendToolResult): SendToolResult {
  const details = result.details
  const taskId = "task_id" in details ? details.task_id : undefined
  if (taskId === undefined) return result
  const worker = manager.get?.(taskId)
  if (worker?.nickname === undefined) return result
  const label = taskReferenceLabel(taskId, worker.nickname)
  return {
    ...result,
    content: result.content.map((part) => part.type !== "text" ? part : {
      ...part,
      text: part.text.includes(taskId)
        ? part.text.replace(taskId, () => label)
        : `${label}: ${part.text}`,
    }),
    details: { ...details, nickname: worker.nickname, ...(worker.name === undefined ? {} : { name: worker.name }) },
  }
}

function validateParams(params: TaskSendInput): SendToolResult | undefined {
  if (params.redispatch === true && params.message !== undefined) {
    return invalidArguments("redispatch replays the task's persisted prompt; message is forbidden with redispatch:true")
  }
  const message = params.message
  if (message === undefined && params.redispatch !== true) return invalidArguments("message is required")
  if (isShutdownRejectWithoutReason(message)) {
    return invalidArguments("reason is required when rejecting a shutdown")
  }
  return undefined
}

function isShutdownRejectWithoutReason(message: TaskSendInput["message"]): boolean {
  return (
    isStructuredMessage(message) &&
    message.type === "shutdown_response" &&
    message.approve === false &&
    (message.reason === undefined || message.reason.trim().length === 0)
  )
}

function firstText(result: Awaited<ReturnType<typeof runTeamSend>>): string {
  const first = result.content[0]
  return first?.type === "text" ? first.text : "Team message sent."
}

export function createTaskSendTool(deps: TaskSendDeps): ToolDefinition<typeof TaskSendParams, SendResultDetails> {
  const resolveCaller = deps.resolveCallerSessionId ?? defaultResolveCallerSessionId
  return {
    name: "task_send",
    label: "Task Send",
    description: DESCRIPTION,
    parameters: TaskSendParams,
    execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
      runTaskSend(deps.manager, params, resolveCaller(ctx), deps.teamRouting, {
        ...(signal === undefined ? {} : { signal }),
        ...(deps.deliverLateOutcome === undefined ? {} : { deliverLateOutcome: deps.deliverLateOutcome }),
      }),
    renderCall: (args, theme) => renderTaskSendCall(args, theme),
    renderResult: (result, options, theme) => renderTaskSendResult(result, options, theme),
  }
}

export type MemberScopedTaskSendDeps = {
  readonly manager: SendManager
  readonly service: TeamToolsService
  readonly teamRunId: string
  readonly from: string
  readonly resolveCallerSessionId?: CallerSessionResolver
}

// senpi declares AnyToolDefinition privately, so mirror defineTool's declared return type instead
// of hand-rolling `ToolDefinition<any, any, any>`: a senpi bump that widens or narrows that
// intersection propagates here rather than silently drifting from the engine's own shape. The
// import is type-only, so it is erased and never binds this module to the engine barrel.
type DefinedTool<TParams extends TSchema, TDetails> = ReturnType<typeof defineTool<TParams, TDetails>>

export function createMemberScopedTaskSendTool(
  deps: MemberScopedTaskSendDeps,
): DefinedTool<typeof MemberScopedTaskSendParams, SendResultDetails> {
  const resolveCaller = deps.resolveCallerSessionId ?? defaultResolveCallerSessionId
  // Returned as a plain literal: senpi's defineTool is an identity helper for type inference
  // (pinned by the senpi API tripwire), so wrapping here would only statically bind this module
  // to the engine barrel. The cast below is type-level only — defineTool was identity at runtime.
  const tool: ToolDefinition<typeof MemberScopedTaskSendParams, SendResultDetails> = {
    name: "task_send",
    label: "Task Send",
    description: MEMBER_SCOPED_DESCRIPTION,
    parameters: MemberScopedTaskSendParams,
    execute: (_toolCallId, params: MemberScopedTaskSendInput, signal, _onUpdate, ctx) =>
      runTaskSend(
        deps.manager,
        params,
        resolveCaller(ctx),
        {
          service: deps.service,
          from: deps.from,
          teamRunId: deps.teamRunId,
        },
        signal === undefined ? {} : { signal },
      ),
    renderCall: (args, theme) => renderMemberScopedTaskSendCall(args, theme),
    renderResult: (result, options, theme) => renderTaskSendResult(result, options, theme),
  }
  return tool as DefinedTool<typeof MemberScopedTaskSendParams, SendResultDetails>
}
