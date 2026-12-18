import { log } from "@oh-my-opencode/utils"
import type { TaskRecord } from "../state"
import { savedRunOwner } from "./recorded-owner"
import {
  defaultTeardownStepDeadline,
  withinTeardownBudget,
  type TeardownStepDeadline,
} from "../lifecycle/teardown-budget"
import { nativeRunOwner, type NativeRunPause } from "./native-child-pause"
import type { RunPauseOwner } from "./ports"
import { createTaskParentControl, type TaskParentWire } from "../runners/task-parent-control"

export function cancelOwner(record: TaskRecord, native?: NativeRunPause): RunPauseOwner | undefined {
  return nativeRunOwner(native) ?? savedRunOwner(record)
}

// Cancellation never falls back to Resume: an older engine would run another turn.
// A missing or unreachable control must still allow abort and permanent teardown.
export async function cancelRunHold(
  owner: RunPauseOwner,
  release: () => Promise<unknown>,
  deadline: TeardownStepDeadline = defaultTeardownStepDeadline,
): Promise<void> {
  try {
    await withinTeardownBudget(deadline, { taskId: owner.runRef.id, pid: undefined }, "abort", async () => {
      await release()
    })
  } catch (error) {
    log("senpi-task inherited hold cleanup failed before teardown", { runRef: owner.runRef, error: String(error) })
  }
}

export async function cancelHostHold(
  owner: RunPauseOwner,
  client: { taskParentWire?(): TaskParentWire },
): Promise<void> {
  await cancelRunHold(owner, async () => {
    const wire = client.taskParentWire?.()
    if (wire !== undefined) await createTaskParentControl(wire).cancelForRun(owner)
  })
}
