import { log } from "@oh-my-opencode/utils"

import type { SuspensionReason, TaskRecord, TaskRunStats, TaskTransition } from "../state"
import type { TaskRecordStore } from "../store"
import type { ManagedChildHandle } from "./child-handle"
import type { HostSessionReplaced } from "../runners/rpc-host/session-client"
import type { ForgetOptions } from "./types"
import { isModelTurnFailure, terminalFailureFields } from "./model-refusals"
import { nowIso } from "./manager-helpers"
import { createProvisionalExitTracker, type ExitConfirmationSchedule } from "./provisional-exit"
import { settlePaused } from "./settle-paused"
import type { ResumedChildTurn } from "../pause/ports"
import { publishHostTaskStatus } from "./host-task-status"
import type { UsageLimitMemory } from "./usage-limit-memory"

export type ManagedOutcome = Awaited<ReturnType<ManagedChildHandle["waitForOutcome"]>>

export type ErrorOutcomeInput = {
  readonly taskId: string
  readonly handle: ManagedChildHandle
  readonly model: string
  readonly epoch: number
  readonly outcome: Extract<ManagedOutcome, { readonly status: "error" }>
  readonly runStats: TaskRunStats | undefined
  readonly timestamp: string
}

// Live manager state the tracker reads through, so every ownership verdict is computed from the
// freshest handles and the freshest on-disk record rather than facts captured when the tracking
// cycle was armed.
export type OutcomeTrackerPorts = {
  readonly scheduleExitConfirmation?: ExitConfirmationSchedule
  readonly store: TaskRecordStore
  readonly now: () => number
  readonly liveHandle: (taskId: string) => ManagedChildHandle | undefined
  readonly tryLoad: (taskId: string) => TaskRecord | null
  readonly runStatsSnapshot: (taskId: string) => TaskRunStats | undefined
  readonly releaseSlot: (taskId: string, model: string, epoch: number) => void
  readonly forget: (taskId: string, options: ForgetOptions) => void
  // `terminal` is supplied only when the store could not persist the terminal state: the on-disk
  // record is then guaranteed non-terminal, so the waiters must be settled from this record instead.
  readonly settleWaiters: (taskId: string, terminal?: TaskRecord) => void
  readonly tryRuntimeFallback: (input: ErrorOutcomeInput) => Promise<boolean>
  // The usage-limit memory the runtime walk consults, so the terminal error judges the chain the same way.
  readonly usageLimits?: UsageLimitMemory
  // A cancel is waiting to stop this task: the run ends as cancelled, never as the failure the stop
  // causes. Settles once that cancel finished, whether or not its own record write landed.
  readonly stopSettlement?: (taskId: string) => Promise<void> | undefined
  readonly pauseSettlement?: (taskId: string, epoch: number) => Promise<void> | undefined
  readonly parkSlot?: (taskId: string, epoch: number) => void
  // Merges (or retains) an isolated child's clone. Awaited BEFORE the terminal record is written, so
  // every result builder - the foreground waiter, the completion notification, task_output - reads
  // one record that already carries merge_result. A late merge would publish "done" before the
  // parent checkout actually holds the work.
  readonly settleIsolation?: (taskId: string, merge: boolean) => Promise<void>
}

export type OutcomeTracker = {
  readonly trackOutcome: (
    taskId: string,
    handle: ManagedChildHandle,
    model: string,
    epoch: number,
    turn?: ResumedChildTurn,
  ) => void
  // The manager no longer owns this task's handle: stop watching it for parks.
  readonly release: (taskId: string) => void
}

// A settled outcome may only terminalize a run the manager STILL owns: the same live handle and
// the run_epoch the tracking cycle was armed under, with a record that is not suspended.
//
// Suspension forgets the handle BEFORE its abort settles ("stale outcome tracking loses ownership
// FIRST"), so the late cancelled/error outcome arrives after ownership is gone and must become a
// no-op - never a cancelled/error terminal on a suspended record. The production residency
// registry delegates forget() to manager.forget(), so ownership loss is the primary guard; the
// residency blocklist is the second wall for a record already persisted_only/rpc_detached whose
// outcome settles through a stale handle mapping.
//
// The blocklist is deliberate, NOT an allowlist of "resident": the dispose/evict teardown paths
// transition residency (disposed/evicted) while leaving status running, and the late outcome is
// the contracted path that terminalizes such a record - blocking it would strand a running record
// nobody can settle (chaos invariant 3 pins this drain behavior).
// Returns the fresh record when the outcome is owned, null otherwise. The record is handed on so a
// failed terminal write can still synthesize the terminal the waiters are owed.
function stoppedRunRecord(ports: OutcomeTrackerPorts, taskId: string, epoch: number): TaskRecord | null {
  const fresh = ports.tryLoad(taskId)
  if (fresh === null || fresh.cancel_requested === undefined || fresh.notification.run_epoch !== epoch) return null
  return STOPPED_RUN_TERMINAL.has(fresh.status) ? null : fresh
}

const STOPPED_RUN_TERMINAL: ReadonlySet<string> = new Set(["completed", "error", "cancelled", "interrupted", "lost"])

function ownedRecord(
  ports: OutcomeTrackerPorts,
  taskId: string,
  handle: ManagedChildHandle,
  epoch: number,
): TaskRecord | null {
  if (ports.liveHandle(taskId) !== handle) return null
  const fresh = ports.tryLoad(taskId)
  if (
    fresh === null ||
    fresh.residency_state === "persisted_only" ||
    fresh.residency_state === "rpc_detached" ||
    fresh.notification.run_epoch !== epoch
  )
    return null
  return fresh
}

// Returns a promise ONLY for an isolated child. A non-isolated child must reach persistTerminal in
// the same microtask it always did: an unconditional await here delays every terminal by a tick and
// breaks callers that read the record straight after the outcome promise settles.
// A failing merge must never strand the run either: the settle records its own failure on the
// record, so anything escaping it is logged and the terminal still lands.
function settleIsolationFor(ports: OutcomeTrackerPorts, owned: TaskRecord, merge: boolean): Promise<void> | undefined {
  const settle = ports.settleIsolation
  if (settle === undefined || owned.isolation === undefined) return undefined
  return settle(owned.task_id, merge).catch((error: unknown) => {
    log("senpi-task isolation settle failed", { taskId: owned.task_id, error: String(error) })
  })
}

function errnoField(error: unknown, key: "code" | "syscall" | "path"): string | undefined {
  if (!(error instanceof Error) || !(key in error)) return undefined
  const value = (error as Error & Record<typeof key, unknown>)[key]
  return typeof value === "string" ? value : undefined
}

export function createOutcomeTracker(ports: OutcomeTrackerPorts): OutcomeTracker {
  const provisional = createProvisionalExitTracker(ports)
  const turns = new Map<string, object>()
  // A park that itself ended the run's turn waits here for that outcome's terminal write (omo#10487).
  const parksAfterTerminal = new Map<string, () => void>()
  // A terminal outcome is never lost to a persistence fault (#8050). When the store cannot write the
  // terminal record (Windows EPERM on the rename after the store's own retries), the run is still
  // settled: the residency is released through forget() and every waiter receives a synthesized
  // error terminal naming the failure, so waitFor resolves and a DAG node folds as failed/retryable
  // instead of pinning its dependents forever. The on-disk record stays non-terminal by necessity.
  function persistTerminal(taskId: string, owned: TaskRecord, timestamp: string, transition: TaskTransition): void {
    try {
      ports.store.transition(taskId, transition)
      publishHostTaskStatus(ports.liveHandle(taskId), taskId, ports.tryLoad(taskId)?.status)
    } catch (error) {
      log("senpi-task manager terminal record write failed", {
        taskId,
        code: errnoField(error, "code"),
        syscall: errnoField(error, "syscall"),
        path: errnoField(error, "path"),
        error: String(error),
      })
      ports.forget(taskId, { path: "park" })
      ports.settleWaiters(taskId, {
        ...owned,
        status: "error",
        error_message: `terminal state could not be persisted: ${error instanceof Error ? error.message : String(error)}`,
        updated_at: timestamp,
        terminal_at: timestamp,
      })
      parksAfterTerminal.delete(taskId)
      return
    }
    ports.settleWaiters(taskId)
    const park = parksAfterTerminal.get(taskId)
    parksAfterTerminal.delete(taskId)
    park?.()
  }

  async function settleErrorOutcome(input: ErrorOutcomeInput): Promise<void> {
    if (await ports.tryRuntimeFallback(input)) return
    // Re-checked after the fallback await: ownership may have moved on while it ran.
    const owned = ownedRecord(ports, input.taskId, input.handle, input.epoch)
    if (owned === null) return

    ports.releaseSlot(input.taskId, input.model, input.epoch)
    // Awaiting even an undefined result would cost a microtask, which is exactly the delay this
    // branch exists to avoid for a non-isolated child.
    const settlingError = settleIsolationFor(ports, owned, false)
    if (settlingError !== undefined) await settlingError
    persistTerminal(input.taskId, owned, input.timestamp, {
      type: "fail",
      timestamp: input.timestamp,
      ...terminalFailureFields(owned, input.outcome.failure, isModelTurnFailure(input.outcome), ports.usageLimits),
      ...(input.outcome.killed === true ? { killed: true } : {}),
      ...(input.runStats === undefined ? {} : { run_stats: input.runStats }),
    })
  }

  // The session parked - the child itself (its recorded endpoint refused the reattach) or the host
  // (idle sweep, generation handoff). No outcome will settle on that handle again, so the record parks
  // at rpc_detached WITH the cause, keeping its status, and the run is released like a suspension.
  // A park that itself ended the run's turn (a turn held on the child's own async work ends as that
  // abandoned work) parks only once that outcome is persisted: forgetting the handle first would drop
  // it and leave a running record whose reopened transcript ends on the held note (omo#10487).
  function parkOwned(
    taskId: string,
    handle: ManagedChildHandle,
    epoch: number,
    reason: SuspensionReason,
    settledTurn = false,
  ): void {
    if (ownedRecord(ports, taskId, handle, epoch) === null) return
    if (settledTurn) {
      parksAfterTerminal.set(taskId, () => parkOwned(taskId, handle, epoch, reason))
      return
    }
    ports.store.mutate(taskId, (fresh) => {
      const { host_pid: _hostPid, ...rest } = fresh
      return { ...rest, residency_state: "rpc_detached", suspension_reason: reason, updated_at: nowIso(ports.now) }
    })
    ports.store.appendEvent(taskId, { type: "suspended", payload: { reason } })
    ports.forget(taskId, { path: "park" })
  }

  // One park watch per task, re-armed with every tracked run. It outlives the run's outcome: a child
  // that stays resident after its turn is exactly the session a host idle sweep parks.
  const parkWatches = new Map<string, () => void>()

  // The host swapped the session under its live routing handle: the child keeps running on a NEW
  // transcript and durable id, so the record follows - no park, no release. Nothing later may
  // reattach-by-path into the abandoned transcript (F9).
  function replaceOwned(taskId: string, handle: ManagedChildHandle, epoch: number, event: HostSessionReplaced): void {
    if (ownedRecord(ports, taskId, handle, epoch) === null) return
    ports.store.mutate(taskId, (fresh) => {
      if (fresh.host_session === undefined) return fresh
      return {
        ...fresh,
        host_session: { ...fresh.host_session, session_path: event.sessionFile },
        child_session_id: event.durableSessionId,
        updated_at: nowIso(ports.now),
      }
    })
    ports.store.appendEvent(taskId, {
      type: "replaced",
      payload: { session_path: event.sessionFile, durable_session_id: event.durableSessionId },
    })
  }

  // One replace watch per task beside the park watch: a resident child whose turn ended is exactly
  // the session a raw client can still issue `new_session` on.
  const replaceWatches = new Map<string, () => void>()

  function watchReplaced(taskId: string, handle: ManagedChildHandle, epoch: number): void {
    const stopReplaced = handle.onReplaced?.((event) => replaceOwned(taskId, handle, epoch, event))
    const stopDurable = handle.onDurableSessionId?.((id) => stampDurableId(taskId, handle, epoch, id))
    if (stopReplaced === undefined && stopDurable === undefined) return
    replaceWatches.set(taskId, () => {
      stopReplaced?.()
      stopDurable?.()
    })
  }

  // The open's own state read did not return the durable id, so this run stamped none at spawn; the
  // first id its handle learns is this run's, and replaces whatever the record still carries from a
  // predecessor run (a relaunch onto a new transcript, #10892). Each handle stamps once: a later report
  // from the same handle is stale, and a known id moves only through replaceOwned (#10873).
  const stampedDurableIds = new WeakSet<ManagedChildHandle>()
  function stampDurableId(taskId: string, handle: ManagedChildHandle, epoch: number, id: string): void {
    if (stampedDurableIds.has(handle) || ownedRecord(ports, taskId, handle, epoch) === null) return
    stampedDurableIds.add(handle)
    ports.store.mutate(taskId, (fresh) =>
      fresh.child_session_id === id ? fresh : { ...fresh, child_session_id: id, updated_at: nowIso(ports.now) },
    )
  }

  function release(taskId: string): void {
    turns.delete(taskId)
    parksAfterTerminal.delete(taskId)
    provisional.release(taskId)
    parkWatches.get(taskId)?.()
    parkWatches.delete(taskId)
    replaceWatches.get(taskId)?.()
    replaceWatches.delete(taskId)
  }

  function watchParks(taskId: string, handle: ManagedChildHandle, epoch: number): void {
    release(taskId)
    const stop = handle.onParked?.((event) =>
      parkOwned(taskId, handle, epoch, event.reason, event.settledTurn === true),
    )
    if (stop !== undefined) parkWatches.set(taskId, stop)
  }

  // The run a pending cancel stopped. The cancel normally wrote the terminal record and let the handle
  // go; when its write failed the run is still ours, and it ends as cancelled here - never as the
  // failure the stop caused, which would also start a runtime fallback.
  async function settleStopped(
    taskId: string,
    handle: ManagedChildHandle,
    model: string,
    epoch: number,
    stopped: Promise<void>,
  ): Promise<void> {
    await stopped
    // A teardown that already let the handle go must not strand the run: the record of this same run,
    // still non-terminal with its cancel on it, is still the cancel's to end.
    const owned = ownedRecord(ports, taskId, handle, epoch) ?? stoppedRunRecord(ports, taskId, epoch)
    if (owned === null) return
    ports.releaseSlot(taskId, model, epoch)
    const runStats = ports.runStatsSnapshot(taskId)
    const timestamp = nowIso(ports.now)
    persistTerminal(taskId, owned, timestamp, {
      type: "cancel",
      timestamp,
      ...(runStats === undefined ? {} : { run_stats: runStats }),
    })
  }

  function trackOutcome(
    taskId: string,
    handle: ManagedChildHandle,
    model: string,
    epoch: number,
    turn?: ResumedChildTurn,
  ): void {
    watchParks(taskId, handle, epoch)
    watchReplaced(taskId, handle, epoch)
    const tracking = {}
    turns.set(taskId, tracking)
    const outcomePromise = turn?.outcome ?? handle.waitForOutcome()
    outcomePromise
      .then(async (outcome) => {
        // A run that ended without a failure, or was stopped, answers no usage-limit probe; only its own probe ends.
        if (outcome.status !== "error") ports.usageLimits?.endProbe(taskId, epoch)
        if (turns.get(taskId) !== tracking) return
        const stopped = ports.stopSettlement?.(taskId)
        if (stopped !== undefined) {
          ports.usageLimits?.endProbe(taskId, epoch)
          return await settleStopped(taskId, handle, model, epoch, stopped)
        }
        // A process kill ends the child itself, even when its last turn was held for a run.
        const killed = outcome.status === "error" && outcome.killed === true
        const paused = killed ? undefined : ports.pauseSettlement?.(taskId, epoch)
        if (paused !== undefined) {
          if (await settlePaused(ports, taskId, handle, epoch, paused)) return
          if (turns.get(taskId) !== tracking) return
          const stoppedNow = ports.stopSettlement?.(taskId)
          if (stoppedNow !== undefined) return await settleStopped(taskId, handle, model, epoch, stoppedNow)
        }
        const owned = ownedRecord(ports, taskId, handle, epoch)
        if (owned === null) return
        const timestamp = nowIso(ports.now)
        const runStats = ports.runStatsSnapshot(taskId)
        if (outcome.status === "error") {
          const input = { taskId, handle, model, epoch, outcome, runStats, timestamp }
          const commit = (): void => {
            if (turns.get(taskId) !== tracking) return
            const stopped = ports.stopSettlement?.(taskId)
            const paused = killed ? undefined : ports.pauseSettlement?.(taskId, epoch)
            const settling =
              stopped !== undefined
                ? settleStopped(taskId, handle, model, epoch, stopped)
                : paused !== undefined
                  ? settlePaused(ports, taskId, handle, epoch, paused).then((handled) => {
                      if (!handled && turns.get(taskId) === tracking)
                        return settleErrorOutcome({ ...input, timestamp: nowIso(ports.now) })
                    })
                  : settleErrorOutcome({ ...input, timestamp: nowIso(ports.now) })
            void settling.catch((error: unknown) => {
              log("senpi-task manager error outcome tracking failed", { taskId, error: String(error) })
            })
          }
          if ((killed && owned.status === "paused") || !provisional.defer(input, owned, commit)) commit()
          return
        }

        // The run stopped for a reason the parent did not ask for - another client's user abort (F10a,
        // partial text kept) or its session being replaced (cause and message) - so it is terminal and
        // resumable, never a failure: no fail transition, no failure notification, no runtime fallback.
        if (outcome.status === "interrupted") {
          ports.releaseSlot(taskId, model, epoch)
          const settlingInterrupted = settleIsolationFor(ports, owned, false)
          if (settlingInterrupted !== undefined) await settlingInterrupted
          persistTerminal(taskId, owned, timestamp, {
            type: "interrupt",
            timestamp,
            ...(outcome.message === undefined ? {} : { error_message: outcome.message }),
            ...(outcome.cause === undefined ? {} : { interrupt_cause: outcome.cause }),
            ...(outcome.finalResponse === undefined ? {} : { final_response: outcome.finalResponse }),
            ...(runStats === undefined ? {} : { run_stats: runStats }),
          })
          return
        }

        ports.releaseSlot(taskId, model, epoch)
        const settling = settleIsolationFor(
          ports,
          owned,
          outcome.status === "completed" && outcome.finalResponse.length > 0,
        )
        if (settling !== undefined) await settling
        const runStatsField = runStats === undefined ? {} : { run_stats: runStats }
        if (outcome.status === "completed" && outcome.finalResponse.length > 0) {
          persistTerminal(taskId, owned, timestamp, {
            type: "complete",
            timestamp,
            final_response: outcome.finalResponse,
            ...runStatsField,
          })
        } else if (outcome.status === "completed") {
          // A clean runner exit is not evidence that the child actually started. A session with
          // only its initiating user prompt can be reported as an empty completion; never publish
          // that as success because the parent would treat the missing work as result-ready.
          persistTerminal(taskId, owned, timestamp, {
            type: "fail",
            timestamp,
            error_message: "child turn produced no assistant output",
            ...runStatsField,
          })
        } else {
          persistTerminal(taskId, owned, timestamp, { type: "cancel", timestamp, ...runStatsField })
        }
      })
      .catch((error: unknown) => log("senpi-task manager outcome tracking failed", { taskId, error: String(error) }))
  }

  return { trackOutcome, release }
}
