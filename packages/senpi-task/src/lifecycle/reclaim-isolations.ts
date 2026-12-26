import { log } from "@oh-my-opencode/utils"
import { processOwnerProbe, type OwnerProbe, type OwnerStatus } from "@oh-my-opencode/isolation-core"
import {
  insideSessionEnded,
  type IsolationRuntime,
  needsCrashSalvage,
  runsInside,
  salvageCrashedIsolation,
  saveLateWork,
  sweepIsolations,
} from "../isolation"
import type { TaskRecord } from "../state"
import { TERMINAL_STATUSES, type LifecycleContext } from "./context"
import { isHostSessionRecord } from "./host-session"

const terminal = (record: TaskRecord) => TERMINAL_STATUSES.has(record.status)

export async function reclaimIsolations(context: LifecycleContext): Promise<void> {
  const runtime = context.isolation
  if (runtime === undefined) return
  const records = context.store.list().records
  const probe = context.isolationProbe ?? lifecycleOwnerProbe(context, records)
  for (const record of records) await saveIfEnded(context, runtime, record, probe)
  const current = context.store.list().records
  try {
    await sweepIsolations(runtime, current, context.isolationProbe ?? lifecycleOwnerProbe(context, current), terminal)
  } catch (error) {
    log("senpi-task isolation sweep failed", { error: String(error) })
  }
}

/** After the teardown of a child: what it wrote since its turn ended is saved, and its clone goes. */
export async function saveAfterTeardown(context: LifecycleContext, taskId: string): Promise<void> {
  const record = context.store.load(taskId)
  if (context.isolation === undefined || record?.isolation === undefined) return
  insideSessionEnded(record.isolation.base_dir)
  if (record.isolation.merge_result?.childMayRun !== true) return
  const probe = context.isolationProbe ?? lifecycleOwnerProbe(context, [record])
  await saveIfEnded(context, context.isolation, record, probe)
}

async function saveIfEnded(
  context: LifecycleContext,
  runtime: IsolationRuntime,
  record: TaskRecord,
  probe: OwnerProbe,
): Promise<void> {
  if (record.isolation === undefined) return
  const { base_dir: baseDir, merge_result } = record.isolation
  const again = merge_result?.childMayRun === true
  if (!again && !needsCrashSalvage(record, terminal)) return
  try {
    // A child that could not be stopped may still write, and what is captured now would not be all of its work. A
    // later start captures it.
    const runsHere = context.registry.get(record.task_id) !== undefined || runsInside(baseDir)
    if (await runtime.mayStillWrite(baseDir, probe, { hostPid: context.hostPid, runsHere })) return
    const ports = { runtime, stateDir: context.store.stateDir, mutate: context.store.mutate }
    await (again ? saveLateWork(ports, record) : salvageCrashedIsolation(ports, record))
  } catch (error) {
    log("senpi-task isolation crash salvage failed", { taskId: record.task_id, error: String(error) })
  }
}

// The swept root is shared by every project, but this store knows only its own tasks, and a stopped daemon
// lists no sessions at all. A daemon-hosted clone is judged ended only for a task this store has settled;
// any other owner, such as another project's parked child, stays unknown.
function lifecycleOwnerProbe(context: LifecycleContext, records: readonly TaskRecord[]): OwnerProbe {
  const settled = new Set(
    records.flatMap((record) =>
      isHostSessionRecord(record) && terminal(record) ? [record.host_session.session_path] : [],
    ),
  )
  return {
    pidAlive: processOwnerProbe.pidAlive,
    async hostSessionAlive(socket, sessionPath): Promise<OwnerStatus> {
      if (!settled.has(sessionPath)) return "unknown"
      const liveness = await context.hostSessionProbe.sessionLiveness({ socket, session_path: sessionPath })
      if (liveness === "live") return "alive"
      return liveness === "gone" ? "dead" : "unknown"
    },
  }
}
