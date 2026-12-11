import { log } from "@oh-my-opencode/utils"
import { processOwnerProbe, type OwnerProbe, type OwnerStatus } from "@oh-my-opencode/isolation-core"
import { needsCrashSalvage, salvageCrashedIsolation, sweepIsolations } from "../isolation"
import type { TaskRecord } from "../state"
import { TERMINAL_STATUSES, type LifecycleContext } from "./context"

const terminal = (record: TaskRecord) => TERMINAL_STATUSES.has(record.status)

export async function reclaimIsolations(context: LifecycleContext): Promise<void> {
  const runtime = context.isolation
  if (runtime === undefined) return
  const records = context.store.list().records
  for (const record of records) {
    if (!needsCrashSalvage(record, terminal)) continue
    try {
      await salvageCrashedIsolation({ runtime, stateDir: context.store.stateDir, mutate: context.store.mutate }, record)
    } catch (error) {
      log("senpi-task isolation crash salvage failed", { taskId: record.task_id, error: String(error) })
    }
  }
  try {
    await sweepIsolations(
      runtime,
      context.store.list().records,
      context.isolationProbe ?? lifecycleOwnerProbe(context),
      (record) => !terminal(record),
    )
  } catch (error) {
    log("senpi-task isolation sweep failed", { error: String(error) })
  }
}

function lifecycleOwnerProbe(context: LifecycleContext): OwnerProbe {
  return {
    pidAlive: processOwnerProbe.pidAlive,
    async hostSessionAlive(socket, sessionPath): Promise<OwnerStatus> {
      const liveness = await context.hostSessionProbe.sessionLiveness({ socket, session_path: sessionPath })
      if (liveness === "live") return "alive"
      return liveness === "gone" ? "dead" : "unknown"
    },
  }
}
