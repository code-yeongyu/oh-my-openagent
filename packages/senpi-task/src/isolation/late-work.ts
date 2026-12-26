import { existsSync, readFileSync, rmSync } from "node:fs"
import { dirname } from "node:path"

import type { IsolationMergeResult, TaskRecord } from "../state"
import type { SalvagePorts } from "./salvage"
import { settleIsolation } from "./settle"

/** By clone, so that a teardown and a session start never look at one at the same time. */
const looking = new Map<string, Promise<void>>()

/**
 * The second look at the clone of a cancelled or failed child, for a caller that knows the child has ended. What it
 * wrote after its first patch is saved beside that patch, which stays as it was; then the clone goes.
 */
export function saveLateWork(ports: SalvagePorts, record: TaskRecord): Promise<void> {
  const baseDir = record.isolation?.base_dir ?? ""
  const running = looking.get(baseDir)
  if (running !== undefined) return running
  const look = lookAgain(ports, record).finally(() => looking.delete(baseDir))
  looking.set(baseDir, look)
  return look
}

async function lookAgain(ports: SalvagePorts, record: TaskRecord): Promise<void> {
  const { isolation, task_id: taskId } = record
  const first = isolation?.merge_result
  if (isolation === undefined || first?.childMayRun !== true) return
  const { runtime, stateDir } = ports
  const late = await settleIsolation({ runtime, stateDir, taskId, artifactsId: `${taskId}-late`, isolation })
  const { childMayRun: _, ...settled } = first
  const lateDir = late.summaryPath === undefined ? undefined : dirname(late.summaryPath)
  const more = !samePatches(first, late)
  if (!more && lateDir !== undefined) rmSync(lateDir, { recursive: true, force: true })
  const merge_result: IsolationMergeResult = {
    ...settled,
    ...(more && lateDir !== undefined ? { lateWorkDir: lateDir } : {}),
    ...(late.omittedSubmodules === undefined ? {} : { omittedSubmodules: late.omittedSubmodules }),
    ...(late.parkedWork === undefined ? {} : { parkedWork: late.parkedWork }),
    ...(late.retainedDir === undefined ? {} : { retainedDir: late.retainedDir }),
    ...(late.error === undefined ? {} : { error: late.error }),
  }
  ports.mutate(taskId, (fresh) =>
    fresh.isolation === undefined ? fresh : { ...fresh, isolation: { ...fresh.isolation, merge_result } },
  )
  if (late.retainedDir === undefined) await runtime.reclaim(isolation.base_dir, taskId)
}

function samePatches(first: IsolationMergeResult, late: IsolationMergeResult): boolean {
  const read = (result: IsolationMergeResult) =>
    [result.patchPath, ...(result.nestedPatchPaths ?? [])].map((path) =>
      path !== undefined && existsSync(path) ? readFileSync(path, "utf8") : undefined,
    )
  return JSON.stringify(read(first)) === JSON.stringify(read(late))
}
