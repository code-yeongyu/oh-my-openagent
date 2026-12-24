import { log } from "@oh-my-opencode/utils"
import { processOwnerProbe, type OwnerProbe, type OwnerStatus } from "@oh-my-opencode/isolation-core"
import { needsCrashSalvage, salvageCrashedIsolation, sweepIsolations } from "../isolation"
import type { TaskRecord } from "../state"
import { TERMINAL_STATUSES, type LifecycleContext } from "./context"
import { isHostSessionRecord } from "./host-session"

const terminal = (record: TaskRecord) => TERMINAL_STATUSES.has(record.status)

export async function reclaimIsolations(context: LifecycleContext): Promise<void> {
  const runtime = context.isolation
  if (runtime === undefined) return
  const records = context.store.list().records
  const probe = context.isolationProbe ?? lifecycleOwnerProbe(context, records)
  for (const record of records) {
    if (record.isolation === undefined || !needsCrashSalvage(record, terminal)) continue
    try {
      // A child that could not be stopped may still write, and what is captured now would not be all of its work. A
      // later start captures it.
      const here = { hostPid: context.hostPid, runsHere: context.registry.get(record.task_id) !== undefined }
      if (await runtime.mayStillWrite(record.isolation.base_dir, probe, here)) continue
      await salvageCrashedIsolation({ runtime, stateDir: context.store.stateDir, mutate: context.store.mutate }, record)
    } catch (error) {
      log("senpi-task isolation crash salvage failed", { taskId: record.task_id, error: String(error) })
    }
  }
  const current = context.store.list().records
  try {
    await sweepIsolations(runtime, current, context.isolationProbe ?? lifecycleOwnerProbe(context, current), terminal)
  } catch (error) {
    log("senpi-task isolation sweep failed", { error: String(error) })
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
