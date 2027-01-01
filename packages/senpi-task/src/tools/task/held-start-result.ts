import type { StartResult, TaskManager } from "../../manager"
import { isTerminalStatus, toolErrorResult, toolResult, type ToolExecutionResult } from "../control/tool-result"
import type { TaskToolDetails } from "./types"

export function heldStartResult(
  manager: TaskManager,
  start: Extract<StartResult, { kind: "held" }>,
): ToolExecutionResult<TaskToolDetails> {
  const record = manager.get(start.task_id)
  const retained = record !== undefined && !isTerminalStatus(record.status)
  const details: TaskToolDetails = {
    task_id: start.task_id,
    status: retained ? record.status : "paused",
    mode: "spawn",
    pause_seq: start.pauseSeq,
  }
  return retained
    ? toolResult(
        `Task ${start.task_id} is ${record.status} and retained. Resume the run to continue; do not start it again.`,
        details,
      )
    : toolErrorResult(
        "Task admission is held by your Stop. No child was retained. Resume the run before retrying.",
        details,
      )
}
