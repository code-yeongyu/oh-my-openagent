import { log } from "@oh-my-opencode/utils"
import type { PauseRegistry } from "../../../../senpi-task/src/pause/registry"
import type { RunRef } from "../../../../senpi-task/src/pause/ports"
import type { TaskRecord } from "../../../../senpi-task/src/state"
import type { StoreMutation } from "./store-mutation-observer"

// A child may die outside controller.cancel (task-kill, a killed owner, reconciliation).
// Retire only this epoch's participant. Shared run fences belong to the run's own controller.
export function watchCancelledTasks(
  ports: {
    runtime: { sessionId?(): string | undefined; releaseRunFence?(ref: RunRef): boolean }
    manager: { get(taskId: string): TaskRecord | undefined }
    onMutation?: (listener: (change: StoreMutation) => void) => void
  },
  registry: PauseRegistry,
) {
  function retire(parent: string, record: TaskRecord) {
    if (record.status !== "cancelled" && record.killed !== true && record.status !== "lost") return
    const ledger = registry.load(parent)
    const participant = ledger?.participants[record.task_id]
    if (!ledger || !participant || participant.runEpoch !== record.notification.run_epoch) return
    const ref = participant.runRef
    if (ref.kind === "task" && ref.id === record.task_id) ports.runtime.releaseRunFence?.(ref)
    registry.drop(parent, ledger.pauseSeq, participant.key)
  }
  ports.onMutation?.(({ record }) => {
    if (record === null) return
    const parent = ports.runtime.sessionId?.()
    if (parent === undefined) return
    try {
      retire(parent, record)
    } catch (error) {
      log("senpi-task cancelled participant cleanup deferred to restore", {
        taskId: record.task_id,
        error: String(error),
      })
    }
  })
  return (parent: string) => {
    const ledger = registry.load(parent)
    if (!ledger) return
    for (const participant of Object.values(ledger.participants)) {
      if (!participant.taskId) continue
      const record = ports.manager.get(participant.taskId)
      if (record) retire(parent, record)
    }
  }
}
