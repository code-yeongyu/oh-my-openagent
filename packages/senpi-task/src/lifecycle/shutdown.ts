import { log } from "@oh-my-opencode/utils"

import type { TaskRecord } from "../state"
import { nowIso, TERMINAL_STATUSES, type LifecycleContext } from "./context"
import { destroyResidentTask } from "./destroy"
import { markSuspensionReason } from "./host-session-record"
import type { ResidentHandle } from "./port"
import { stopOwnedChildren, stoppedOwnerTask } from "./stopped-owner"
import { withinTeardownBudget, type TeardownStep } from "./teardown-budget"
import type { SuspendFailure, SuspendInput, SuspendSummary } from "./types"

/**
 * On session_shutdown, SUSPEND this session's children instead of destroying them: live handles
 * are detached or torn down, but the records survive as persisted_only / rpc_detached so
 * a later session resume can revive them. The scan covers TWO populations: registry handles AND
 * pending records owned by this session/host (pending children have no handle and no session file
 * yet, so a handle-only scan would strand them). Deliberately-stopped children (cancelled/lost
 * status, or the durable killed fact) are still DISPOSED through the destruction port - they must
 * never revive. When resume_children is off, local children use the legacy destruction path.
 */
export async function suspendOnSessionShutdown(
  context: LifecycleContext,
  input: SuspendInput,
): Promise<SuspendSummary> {
  const stoppedOwner = stoppedOwnerTask(context, input.parentSessionId, input.ownTaskId)
  if (stoppedOwner !== undefined) return stopOwnedChildren(context, input, stoppedOwner)
  if (context.config.resume_children === false) return disposeAllOnShutdown(context, input)

  const failures: SuspendFailure[] = []
  let suspendedInProcess = 0
  let suspendedRpc = 0
  let suspendedPending = 0
  let disposed = 0

  for (const handle of [...context.registry.entries()]) {
    const record = context.store.load(handle.task_id)
    if (!isOwnedChild(record, context, input.parentSessionId)) continue
    // A deliberately-stopped child routes through the destruction port with the "cancel" cause:
    // the old "shutdown" cause is removed and "cancel" is the deliberate-stop family - a cosmetic
    // event label only, with identical teardown behavior. killed === true is a durable record FACT
    // (normally carried on a status:"error" record), so it is tested explicitly here.
    if (record.killed === true || record.status === "cancelled" || record.status === "lost") {
      try {
        await destroyResidentTask(context, handle.task_id, "cancel")
        disposed += 1
      } catch (error) {
        failures.push({ task_id: handle.task_id, error: String(error) })
      }
      continue
    }
    try {
      await suspendHandle(context, handle, input.reason)
      // senpi#3493: a quit-parked record must say WHY it is still "running" - the owning session
      // exited, so nothing revives the child until that session resumes and task_output can present
      // it as "resuming (session quit)" instead of a bare running record. Other shutdown reasons
      // keep today's behavior (a reload revives through the new generation; the opt-out disposes).
      if (input.reason === "quit") markSuspensionReason(context, handle.task_id, "session_quit")
      if (handle.kind === "in-process") suspendedInProcess += 1
      else suspendedRpc += 1
    } catch (error) {
      failures.push({ task_id: handle.task_id, error: String(error) })
    }
  }

  for (const record of context.store.list().records) {
    if (record.status !== "pending" || record.killed === true) continue
    if (!isOwnedChild(record, context, input.parentSessionId)) continue
    if (context.registry.get(record.task_id) !== undefined) continue
    try {
      context.dequeuePending(record.task_id)
      context.store.transition(record.task_id, { type: "persist_only", timestamp: nowIso(context) })
      context.store.appendEvent(record.task_id, { type: "suspended", payload: { reason: input.reason } })
      if (input.reason === "quit") markSuspensionReason(context, record.task_id, "session_quit")
      suspendedPending += 1
    } catch (error) {
      failures.push({ task_id: record.task_id, error: String(error) })
    }
  }

  const summary: SuspendSummary = {
    suspended_in_process: suspendedInProcess,
    suspended_rpc: suspendedRpc,
    suspended_pending: suspendedPending,
    disposed,
    failures,
  }
  log("senpi-task session shutdown suspend", {
    parentSessionId: input.parentSessionId,
    reason: input.reason,
    ...summary,
  })
  return summary
}

// Suspend one resident handle: the registry forgets it FIRST (stale outcome tracking loses
// ownership before teardown settles the turn, so no cancelled/error terminal can land on the
// suspended record), then local resources are torn down and the record is parked at its suspended
// residency. The pre-dispose steps are best-effort so dispose ALWAYS runs.
export async function suspendHandle(
  context: LifecycleContext,
  handle: ResidentHandle,
  reason: string,
  owns: () => boolean = () => true,
): Promise<void> {
  if (owns()) context.registry.forget(handle.task_id, { path: "park" })
  const target = { taskId: handle.task_id, pid: handle.pid }
  if (handle.kind !== "host-session") {
    await bestEffort(handle.task_id, "abort", () =>
      withinTeardownBudget(context.teardownStepDeadline, target, "abort", () => handle.abort()),
    )
  }
  // A finished child's session stays loaded on the daemon after the detach: its terminal status goes
  // out first, over the attachment, so a successor host drops the park instead of reopening it (omo#10778).
  const status = owns() ? context.store.load(handle.task_id)?.status : undefined
  const publish = handle.publishTaskStatus?.bind(handle)
  if (status !== undefined && TERMINAL_STATUSES.has(status) && publish !== undefined) {
    await bestEffort(handle.task_id, "publish_task_status", () =>
      withinTeardownBudget(context.teardownStepDeadline, target, "publish_task_status", () => publish(status)),
    )
  }
  if (handle.kind === "rpc")
    await bestEffort(handle.task_id, "terminate", () =>
      withinTeardownBudget(context.teardownStepDeadline, target, "terminate", () => handle.terminate({ park: true })),
    )
  try {
    await withinTeardownBudget(context.teardownStepDeadline, target, "dispose", () => handle.dispose())
  } catch (error) {
    if (owns()) context.failedTeardowns.add(handle.task_id)
    throw error
  }
  if (!owns()) return
  context.failedTeardowns.delete(handle.task_id)
  context.store.transition(handle.task_id, {
    type: handle.kind === "in-process" ? "persist_only" : "detach_rpc",
    timestamp: nowIso(context),
  })
  context.store.appendEvent(handle.task_id, { type: "suspended", payload: { reason } })
}

// The opt-out still destroys local children and leaves pending records untouched. A daemon turn
// belongs to the host, not the exiting parent; it detaches even when automatic revival is disabled.
async function disposeAllOnShutdown(context: LifecycleContext, input: SuspendInput): Promise<SuspendSummary> {
  const entries = [...context.registry.entries()]
  let suspendedRpc = 0
  let disposed = 0
  for (const handle of entries) {
    if (handle.kind === "host-session") {
      if (!isOwnedChild(context.store.load(handle.task_id), context, input.parentSessionId)) continue
      await suspendHandle(context, handle, input.reason)
      suspendedRpc += 1
      continue
    }
    await destroyResidentTask(context, handle.task_id, "cancel")
    disposed += 1
  }
  const summary: SuspendSummary = {
    suspended_in_process: 0,
    suspended_rpc: suspendedRpc,
    suspended_pending: 0,
    disposed,
    failures: [],
  }
  log("senpi-task session shutdown dispose-all (resume_children=false)", { total: entries.length })
  return summary
}

function isOwnedChild(
  record: TaskRecord | null,
  context: LifecycleContext,
  parentSessionId: string,
): record is TaskRecord {
  return record !== null && record.parent_session_id === parentSessionId && record.host_pid === context.hostPid
}

async function bestEffort(taskId: string, step: TeardownStep, run: () => Promise<void>): Promise<void> {
  try {
    await run()
  } catch (error) {
    log("senpi-task suspend pre-dispose step rejected", { taskId, step, error: String(error) })
  }
}
