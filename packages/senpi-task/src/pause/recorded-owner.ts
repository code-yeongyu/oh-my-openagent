import type { TaskRecord } from "../state"
import type { RunPauseOwner } from "./ports"

export function recordRunOwner(owner: RunPauseOwner): NonNullable<TaskRecord["run_pause"]> {
  return { parent_session_id: owner.parentSessionId, parent_pause_seq: owner.parentPauseSeq, run_ref: owner.runRef }
}

export function savedRunOwner(record: TaskRecord): RunPauseOwner | undefined {
  const saved = record.run_pause
  return saved === undefined
    ? undefined
    : { parentSessionId: saved.parent_session_id, parentPauseSeq: saved.parent_pause_seq, runRef: saved.run_ref }
}
