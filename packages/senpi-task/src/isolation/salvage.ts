import { dirname, resolve } from "node:path"

import type { TaskRecord } from "../state"
import { settleIsolation } from "./settle"
import type { IsolationRuntime, OwnerProbe, SweepResult } from "./runtime"

export type SalvagePorts = {
  readonly runtime: IsolationRuntime
  readonly stateDir: string
  readonly mutate: (taskId: string, mutation: (record: TaskRecord) => TaskRecord) => unknown
}

export function needsCrashSalvage(record: TaskRecord, terminal: (record: TaskRecord) => boolean): boolean {
  return record.isolation !== undefined && record.isolation.merge_result === undefined && terminal(record)
}

// The merge kinds whose changes did not land: their clone is renamed aside, or still here if that failed.
const UNLANDED_KINDS = new Set(["not-applied", "branch-merge-failed"])

/**
 * Whether a clone may still be the only copy of the child's work. An unfinished task's always is. A finished
 * one's is until its delta reached the artifacts (which always write a summary) and its merge did not fail.
 */
export function owesIsolatedWork(record: TaskRecord, terminal: (record: TaskRecord) => boolean): boolean {
  if (record.isolation === undefined) return false
  const merge = record.isolation.merge_result
  return !terminal(record) || merge?.summaryPath === undefined || UNLANDED_KINDS.has(merge.kind)
}

/**
 * A host that died mid-run never got to judge the child's work, so its delta is captured as
 * artifacts and NEVER auto-merged: replaying an unreviewed child's edits into the checkout on the
 * next startup is exactly the surprise isolation exists to prevent.
 */
export async function salvageCrashedIsolation(ports: SalvagePorts, record: TaskRecord): Promise<void> {
  const isolation = record.isolation
  if (isolation === undefined) return
  const merge_result = await settleIsolation({
    runtime: ports.runtime,
    stateDir: ports.stateDir,
    taskId: record.task_id,
    isolation,
    reason: "host_crashed",
  })
  ports.mutate(record.task_id, (fresh) =>
    fresh.isolation === undefined ? fresh : { ...fresh, isolation: { ...fresh.isolation, merge_result } },
  )
}

export function sweepRootsFor(runtime: IsolationRuntime, records: readonly TaskRecord[]): readonly string[] {
  const roots = new Set<string>(runtime.sweepRoots)
  for (const record of records) {
    if (record.isolation !== undefined) roots.add(dirname(record.isolation.base_dir))
  }
  return [...roots]
}

export function sweepIsolations(
  runtime: IsolationRuntime,
  records: readonly TaskRecord[],
  probe: OwnerProbe,
  terminal: (record: TaskRecord) => boolean,
): Promise<SweepResult> {
  const owed = new Set(
    records.flatMap((record) =>
      record.isolation !== undefined && owesIsolatedWork(record, terminal) ? [resolve(record.isolation.base_dir)] : [],
    ),
  )
  return runtime.sweep(sweepRootsFor(runtime, records), probe, owed)
}
