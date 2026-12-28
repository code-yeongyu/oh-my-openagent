import type { TaskRecord } from "./record-types"

/**
 * Whether a handle minted at `refEpoch` still names the task's current run.
 *
 * - `live`: `run_start_epoch <= refEpoch <= run_epoch`. Epoch moves inside one run (model fallback,
 *   fallback handoff, reattach) keep a handle live; a revive raises `run_start_epoch` past it.
 * - `superseded`: a revive started a newer run after the handle was minted.
 * - `legacy`: the record predates `run_start_epoch`, so only an exact epoch match is trusted and a
 *   handle from before an in-run epoch move cannot be told apart from one before a revive.
 * - `unknown`: the handle names an epoch this record never reached.
 */
export type RunFence = "live" | "superseded" | "legacy" | "unknown"

export function fenceRun(record: TaskRecord, refEpoch: number): RunFence {
  const current = record.notification.run_epoch
  if (refEpoch > current) return "unknown"
  if (record.run_start_epoch === undefined) return refEpoch === current ? "live" : "legacy"
  return refEpoch >= record.run_start_epoch ? "live" : "superseded"
}

// Unlike a user handle, an answer from a host is not transferable across a reattach,
// a new residency claim, or a different route within the same run (#17202).
export function stopOwnerKey(record: TaskRecord): string {
  const session = record.host_session
  return JSON.stringify([
    record.task_id,
    record.notification.run_epoch,
    record.residency_claim,
    record.host_pid,
    record.runner_kind,
    session?.socket,
    session?.instance_id,
    session?.routing_id,
    session?.session_path,
  ])
}

export function acceptsStopProof(record: TaskRecord, owner: string): boolean {
  return (
    (record.status === "running" || record.status === "paused") &&
    record.killed !== true &&
    stopOwnerKey(record) === owner
  )
}

/**
 * The epoch the next run, or the next in-run move, takes: one above every epoch this record ever issued, including one a
 * rollback took back. Epochs therefore never repeat for a task, and a ref names at most one run for its whole life.
 */
export function nextRunEpoch(record: TaskRecord): number {
  return Math.max(record.notification.run_epoch, record.burnt_epoch ?? 0) + 1
}

/**
 * `restored` with the run `undone` was running burnt: a rollback took that run back, but its epoch was issued once (a
 * handle may name it), so `nextRunEpoch` starts every later run above it. The one implementation of that rule, shared by
 * every rollback.
 */
export function burnUndoneRun(restored: TaskRecord, undone: TaskRecord): TaskRecord {
  return {
    ...restored,
    burnt_epoch: Math.max(restored.burnt_epoch ?? 0, undone.burnt_epoch ?? 0, undone.notification.run_epoch),
  }
}

/**
 * A stop accepted for the running run (durable `cancel_requested`, written before its terminal) owns how that run ends.
 * A revival whose prompt was refused never takes such a run back: the pending stop settles it as cancelled.
 */
export function acceptedStopOwnsRun(record: TaskRecord): boolean {
  return record.status === "running" && record.cancel_requested !== undefined
}

// A record written before run_start_epoch existed names no run start, and its run_epoch moves inside a
// run (model fallback, reattach), so it cannot key a run. Every such run gets this one fixed key until
// its first revive, which always writes a real run_start_epoch.
export const LEGACY_RUN_START_EPOCH = -1

// The run_start_epoch of the record's current run, or LEGACY_RUN_START_EPOCH for a pre-field record.
export function currentRunStartEpoch(record: TaskRecord | null): number | undefined {
  return record === null ? undefined : (record.run_start_epoch ?? LEGACY_RUN_START_EPOCH)
}
