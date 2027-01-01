import type { AgentSessionEvent } from "@code-yeongyu/senpi"

import { usageLimitScope } from "../../manager/credential-failure"
import type { RunnerOutcome } from "../in-process/child-handle"
import type { ChildExitOutcome } from "../types"
import { endedTurnOutcome, finishedTurnOutcome, type PendingWorkEvidence } from "../pending-async-work"
import { mapExitOutcomeToError } from "./exit-mapping"

export function promptFailureOutcome(error: unknown): RunnerOutcome {
  const message = error instanceof Error ? error.message : String(error)
  return { status: "error", failure: { kind: "child-prompt-failed", message, cause: error } }
}

export type TurnLimitReset = {
  readonly provider: string
  readonly model: string
  readonly timestamp: number
  readonly clock: string
}

// Senpi can narrow a gateway limit to one model at agent_end. Its safe explanation then omits
// the provider's clock (#17374). Keep only a clock from turn_end, never the diagnostic around it.
export function turnLimitReset(message: unknown): TurnLimitReset | undefined {
  if (!isAssistantRecord(message) || message.stopReason !== "error") return undefined
  const { provider, model, timestamp, errorMessage } = message
  if (typeof provider !== "string" || !provider || typeof model !== "string" || !model) return undefined
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return undefined
  if (typeof errorMessage !== "string" || usageLimitScope(errorMessage) === undefined) return undefined
  const clock =
    /\bresets? +(?:at +)?((?:0?[1-9]|1[0-2])(?::[0-5]\d)? ?[ap]m|(?:[01]?\d|2[0-3]):[0-5]\d)(?= *[.;,")}]| *$)/i.exec(
      errorMessage,
    )?.[1]
  return clock === undefined ? undefined : { provider, model, timestamp, clock }
}

function modelLimitMessage(assistant: Record<string, unknown>, reset: TurnLimitReset): string | undefined {
  const { errorCause, errorMessage, provider, model, timestamp } = assistant
  if (provider !== reset.provider || model !== reset.model || timestamp !== reset.timestamp) return undefined
  if (!isRecord(errorCause) || errorCause.type !== "usage_limit" || errorCause.scope !== "model") return undefined
  // Leave existing resets, account advice and out-of-credit instructions exactly as projected.
  if (errorMessage !== `${provider}/${model} hit its usage limit`) return undefined
  return `${errorMessage} (resets ${reset.clock})`
}

export function agentEndOutcome(
  event: Extract<AgentSessionEvent, { readonly type: "agent_end" }>,
  baseline: string | undefined,
  observedText: string | undefined,
  abortedByUser = false,
  reset?: TurnLimitReset,
): RunnerOutcome {
  const messages: readonly unknown[] = Array.isArray(event.messages) ? event.messages : []
  let assistant: Record<string, unknown> | undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (isAssistantRecord(message)) {
      assistant = message
      break
    }
  }
  const stopReason = assistant === undefined ? undefined : readString(assistant.stopReason)
  const errorMessage = assistant === undefined ? undefined : readString(assistant.errorMessage)
  const aborted = readBooleanField(event, "aborted")
  const abortSource = readAbortSource(event)
  const abortedBy = readAbortedBy(event)
  // omo's own abort is a cancellation no matter how the run then reports its end.
  if (abortedByUser) return { status: "cancelled" }
  // A host that replaced the session stopped the turn; that cause outranks a generic user abort.
  const replaced = aborted ? replacementCause(event) : undefined
  if (replaced !== undefined) return replaced
  const messageText = assistant === undefined ? undefined : extractAssistantText(assistant)
  const final = messageText ?? (observedText !== baseline ? observedText : undefined)
  if (aborted || stopReason === "error" || stopReason === "aborted") {
    // Another client's user abort is an interruption - resumable, partial text kept, never a
    // failure (F10a). Provider/system aborts and aborts the host did not attribute stay errors;
    // todo 29 refines system + deadline.
    if (aborted && abortSource === "user") {
      return {
        status: "interrupted",
        ...(final !== undefined && final.length > 0 ? { finalResponse: final } : {}),
        ...(abortedBy !== undefined ? { abortedBy } : {}),
      }
    }
    const withReset =
      !aborted && stopReason === "error" && assistant && reset ? modelLimitMessage(assistant, reset) : undefined
    return {
      status: "error",
      failure: {
        kind: "child-turn-failed",
        message: withReset ?? errorMessage ?? `RPC child turn ended with stopReason "${stopReason ?? "aborted"}"`,
      },
    }
  }
  if (final !== undefined && final.length > 0) return { status: "completed", finalResponse: final }
  return {
    status: "error",
    failure:
      errorMessage === undefined
        ? { kind: "child-turn-failed", message: "RPC child turn produced no assistant output", no_output: true }
        : { kind: "child-turn-failed", message: errorMessage },
  }
}

/**
 * A host that replaces a busy session (new_session, fork, switch_session) aborts its turn first and names
 * the replacement on that agent_end (senpi#3357). The child did not ask for that stop: it is an interrupt
 * the parent must hear about, resumable with task_send, never a failed turn.
 */
function replacementCause(event: unknown): RunnerOutcome | undefined {
  const cause = isRecord(event) ? event.abortCause : undefined
  if (!isRecord(cause) || cause.kind !== "session_replaced") return undefined
  const by = readString(cause.reason)
  const target = readString(cause.targetSessionId)
  return {
    status: "interrupted",
    cause: "session_replaced",
    message: `The child's session was replaced${by === undefined ? "" : ` (${by})`}${target === undefined ? "" : ` by ${target}`}, which stopped its running turn. Use task_send to continue it in the new session.`,
  }
}

// `evidence`: the child's own async work as the engine last reported it. Text streamed while that work
// was pending is a held note whose work ends with the session, never the result (omo#10487).
export function exitTurnOutcome(
  exit: ChildExitOutcome,
  finalText: string | undefined,
  evidence: PendingWorkEvidence,
): RunnerOutcome {
  const processExit =
    exit.facts.pid !== undefined && exit.kind !== "spawn_error"
      ? { exit: { kind: exit.kind, code: exit.facts.code, signal: exit.facts.signal } }
      : {}
  if (exit.kind === "clean" && finalText !== undefined && finalText.length > 0) {
    return finishedTurnOutcome(finalText, evidence)
  }
  if (exit.kind === "clean") {
    return endedTurnOutcome(
      {
        status: "error",
        failure: {
          kind: "child-turn-failed",
          message: "RPC child exited without assistant output",
          no_output: true,
          ...processExit,
        },
      },
      evidence,
    )
  }
  const facts = mapExitOutcomeToError(exit, { alreadyTerminal: false })
  return {
    status: "error",
    failure: {
      kind: "child-prompt-failed",
      message: facts?.error_message ?? "RPC child terminated abnormally",
      ...processExit,
    },
    ...(facts?.killed === true ? { killed: true } : {}),
  }
}

export function extractAssistantText(message: unknown): string | undefined {
  if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) {
    return undefined
  }
  const text = message.content
    .filter((part: unknown): part is { type: "text"; text: string } => isTextPart(part))
    .map((part) => part.text)
    .join("")
  return text.length > 0 ? text : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isAssistantRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.role === "assistant"
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function readBooleanField(value: unknown, key: string): boolean {
  return isRecord(value) && value[key] === true
}

function readAbortSource(event: unknown): "user" | "provider" | "system" | undefined {
  if (!isRecord(event)) return undefined
  const value = event.abortSource
  return value === "user" || value === "provider" || value === "system" ? value : undefined
}

function readAbortedBy(event: unknown): string | undefined {
  return isRecord(event) && typeof event.abortedBy === "string" ? event.abortedBy : undefined
}

function isTextPart(part: unknown): part is { type: "text"; text: string } {
  return isRecord(part) && part.type === "text" && typeof part.text === "string"
}
