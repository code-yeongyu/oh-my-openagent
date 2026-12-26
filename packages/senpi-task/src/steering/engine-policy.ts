import { createHash } from "node:crypto"

import { interactionPolicyForAgent } from "../agents"
import { type DeferralOutlook, deferralOutlookFor } from "../lifecycle/deferred-revival-reasons"
import { isHostSessionRecord } from "../lifecycle/host-session"
import { nextRunEpoch, type TaskRecord } from "../state"
import type { RedispatchOutcome, SendOutcome } from "./types"

const NOT_FOUND_SUGGESTION = "Use /tasks to see available tasks, or task_output to read a known task."

export function sendNotFound(idOrName: string): SendOutcome {
  return { kind: "not_found", reason: `No task found for "${idOrName}".`, suggestion: NOT_FOUND_SUGGESTION }
}

export function redispatchNotFound(idOrName: string): RedispatchOutcome {
  return { kind: "not_found", reason: `No task named ${idOrName}.` }
}

export function oneShotPolicyDenial(record: TaskRecord): SendOutcome | undefined {
  const agentType = record.agent_type
  if (agentType === undefined) return undefined
  const policy = interactionPolicyForAgent(agentType)
  if (policy?.oneShot !== true) return undefined
  return { kind: "one_shot_agent", task_id: record.task_id, agent: agentType, message: policy.sendDenialReminder }
}

const DEFERRAL_OUTLOOK_TEXT: Readonly<Record<DeferralOutlook, string>> = {
  recovering: "automatic recovery is in progress; it will resume or end within the recovery budget.",
  ending: "it cannot be resumed and is being ended automatically.",
}

/** The sentence a deferral outlook is shown as; tests compare against it rather than restating the prose. */
export function deferralOutlookText(outlook: DeferralOutlook): string {
  return DEFERRAL_OUTLOOK_TEXT[outlook]
}

export function notContinuableReason(record: TaskRecord): string {
  // Persisted-only and non-terminal RPC children resume only with their session. Terminal RPC
  // children with a transcript are the sole suspended records eligible for lazy task_send revival.
  if (record.residency_state === "persisted_only" || record.residency_state === "rpc_detached") {
    if (record.suspension_reason === "revival_deferred") {
      const reason = record.revival_deferred_reason ?? "unknown"
      return `Task ${record.task_id} is recovering (${reason}); ${DEFERRAL_OUTLOOK_TEXT[deferralOutlookFor(reason, isHostSessionRecord(record))]}`
    }
    return `Task ${record.task_id} is recovering automatically.`
  }
  if (record.residency_state === "disposed")
    return `Task ${record.task_id} was disposed and can no longer be continued.`
  if (record.residency_state === "evicted")
    return `Task ${record.task_id} was evicted from residency and can no longer be continued.`
  return `Task ${record.task_id} is ${record.status} and can no longer be continued.`
}

export function messageSha256(message: string): string {
  return createHash("sha256").update(message, "utf8").digest("hex")
}

export function deliveryUncertain(record: TaskRecord, runEpoch: number): SendOutcome {
  return {
    kind: "delivery_uncertain",
    task_id: record.task_id,
    run_epoch: runEpoch,
    reason: "Message delivery could not be confirmed durably; inspect task_output before continuing.",
    suggestion: "Do not resend automatically; inspect task_output and explicitly resolve the recorded delivery first.",
  }
}

export function uncertainDeliveryDenial(record: TaskRecord, message: string): SendOutcome | undefined {
  const uncertain = record.revive_delivery_uncertain
  if (uncertain === undefined) return undefined
  // Retained batches cannot be retried implicitly, even by a distinct message. An ordinary
  // running turn without a retained batch still accepts distinct steering as before.
  if (
    record.status !== "running" ||
    (record.pending_steering?.length ?? 0) > 0 ||
    (uncertain.run_epoch === record.notification.run_epoch && uncertain.message_sha256 === messageSha256(message))
  ) {
    return deliveryUncertain(record, uncertain.run_epoch)
  }
  return undefined
}

export function lazyRevivalFailure(record: TaskRecord, reason: string): SendOutcome {
  return {
    kind: "not_continuable",
    task_id: record.task_id,
    reason: `Task ${record.task_id} could not be revived: ${reason}`,
    suggestion: "Use task_output to read the final result.",
  }
}

export function buildRevived(record: TaskRecord, timestamp: string): TaskRecord {
  // Finished-run output and timing reset; unresolved delivery is durable evidence, not run
  // bookkeeping. Only explicit resolution or acknowledgment may remove its marker.
  const {
    final_response: _final,
    error_message: _error,
    failure_kind: _failureKind,
    interrupt_cause: _interruptCause,
    failure_reason: _failureReason,
    run_stats: _stats,
    terminal_at: _terminalAt,
    provisional_exit: _provisionalExit,
    stop_reason: _stopReason,
    deadline: _deadline,
    awaiting_input: _awaitingInput,
    ...rest
  } = record
  const priorRunsCost = foldPriorRunsCost(record)
  return {
    ...rest,
    ...(priorRunsCost === undefined ? {} : { prior_runs_cost_usd: priorRunsCost }),
    status: "running",
    residency_state: "resident",
    updated_at: timestamp,
    notification: { ...record.notification, run_epoch: nextRunEpoch(record) },
    // A revive is a new user-visible run: handles minted before it no longer name the current run.
    run_start_epoch: nextRunEpoch(record),
  }
}

/**
 * An isolated child's checkout is captured, merged and removed when its run ends. A child that worked on after that
 * would write where nobody looks, under a record that says its changes were applied (#17825).
 */
export function closedIsolationDenial(record: TaskRecord, settling: boolean): SendOutcome | undefined {
  if (record.isolation === undefined) return undefined
  const open = record.status === "pending" || record.status === "running" || record.status === "paused"
  if (open && !settling && record.isolation.merge_result === undefined) return undefined
  return {
    kind: "admission_refused",
    task_id: record.task_id,
    reason: `isolated_not_revivable: Task ${record.task_id} worked in a separate checkout that was closed when the task ended, so nothing was sent. Read its result with task_output and start a new task for further work.`,
  }
}

export function evictionRefusal(taskId: string): SendOutcome {
  return {
    kind: "not_continuable",
    task_id: taskId,
    reason: `Task ${taskId} is being evicted; send was not started.`,
    suggestion: "Use task_output to read the final result.",
  }
}

// The finished run's reported spend joins the earlier runs' before its run_stats is dropped, so the
// task's lifetime cost (prior_runs_cost_usd + the current run's) survives every revive (senpi#2471).
// A "partial" (lower-bound) cost counts too, as the live subagent cost ledger counts it; otherwise
// a revive would drop it from the footer total.
function foldPriorRunsCost(record: TaskRecord): number | undefined {
  const status = record.run_stats?.cost_status
  const finished = status === "reported" || status === "partial" ? (record.run_stats?.cost_usd ?? 0) : 0
  const total = (record.prior_runs_cost_usd ?? 0) + (Number.isFinite(finished) && finished > 0 ? finished : 0)
  return total > 0 ? total : undefined
}
