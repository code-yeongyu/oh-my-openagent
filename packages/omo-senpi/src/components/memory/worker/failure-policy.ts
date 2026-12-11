import {
  BASE_REPLACED_REASON,
  REFLECTION_PARK_DETAIL_MAX_CHARS,
  type ReflectionFailureSignal,
  type ReflectionOutcome,
} from "@oh-my-opencode/memory-core"

import { childFailureCause, failureFingerprint } from "./failure-detail"
import { REFLECTION_HOST_STOPPING } from "./launcher-identity"
import { isModelUnreachableDetail } from "./memory-model-attempts"
import type { ReflectionReservationCompleteOptions } from "./runner-types"

export interface ReflectionFailureDecision {
  readonly outcome: ReflectionOutcome
  readonly reason?: string
  readonly detail?: string
}

// Reasons that cannot heal on their own: the child's environment or output is wrong, not busy.
const NON_RETRYABLE_REASONS = new Set([
  "invalid_target",
  "completion_validation",
  "missing_validated_tip",
  "missing_worktree",
  "secret_like_content",
])

// Outcomes the child did not cause: the parent repo was busy or drifted while the run merged.
const ENVIRONMENTAL_OUTCOMES = new Set<ReflectionOutcome>(["parent_dirty", "merge_conflict", "timed_out"])

const NON_RETRYABLE_DETAIL =
  /\bModel "[^"]+" not found\b|\bmodel_not_visible\b|\bexhausted\b|\bNo API key\b|\bauth_missing\b|\bENOENT\b|\bexecvp\(\)|\bsandbox-exec\b|\bbwrap\b|\bsupervisor exited with 0\b|\bdid not receive a pid\b|\bnot a git repository\b/i

const RETRYABLE_DETAIL =
  /\b(?:429|502|503|504|529)\b|\brate.?limit|\busage_limit|\bcooling down\b|\boverloaded\b|\bEAGAIN\b|\bECONNRESET\b|\bECONNREFUSED\b|\bETIMEDOUT\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\btemporarily unavailable\b|\bsocket hang up\b|\bprovider_unavailable\b|\bdeadline_exceeded\b|\bdied before publishing\b/i

export function classifyReflectionFailure(decision: ReflectionFailureDecision): ReflectionFailureSignal | undefined {
  if (decision.outcome === "merged" || decision.outcome === "no_changes") return undefined
  const detail = decision.detail?.slice(0, REFLECTION_PARK_DETAIL_MAX_CHARS)
  return {
    fingerprint: failureFingerprint(decision.reason, decision.detail),
    retryable: isRetryable(decision),
    ...(isModelUnreachableDetail(decision.detail) ? { definitive: true } : {}),
    ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    ...(detail === undefined ? {} : { detail }),
  }
}

/**
 * What `reservation.complete()` is told about a finished run. A run stopped by its host shutting down is not a
 * failure: its active reservation is cleared and pending work waits for a healthy launcher. A run dropped because the parent's history was
 * replaced under it (#15918) neither counts toward the park streak nor clears it: it says nothing about the
 * identity's health.
 */
export function reflectionCompletionOptions(
  decision: ReflectionFailureDecision,
): ReflectionReservationCompleteOptions | undefined {
  if (decision.reason === REFLECTION_HOST_STOPPING) return { deferPending: true }
  if (decision.reason === BASE_REPLACED_REASON) return { parkNeutral: true }
  const failure = classifyReflectionFailure(decision)
  return failure === undefined ? undefined : { failure }
}

function isRetryable(decision: ReflectionFailureDecision): boolean {
  if (ENVIRONMENTAL_OUTCOMES.has(decision.outcome)) return true
  if (decision.outcome === "dirty_uncommitted") return false
  if (decision.reason !== undefined && NON_RETRYABLE_REASONS.has(decision.reason)) return false
  const cause = childFailureCause(decision.detail) ?? ""
  const text = `${cause}\n${decision.detail ?? ""}`
  if (RETRYABLE_DETAIL.test(cause)) return true
  if (NON_RETRYABLE_DETAIL.test(text)) return false
  return true
}
