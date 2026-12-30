import type { TaskRecord, TaskStatus } from "@oh-my-opencode/senpi-task"

import type { SenpiExtensionAPI } from "../../extension/types"
import { isTerminalStatus } from "./store-status-edge"
import type { StoreMutation } from "./store-mutation-observer"

// The vocabulary Orca's native-chat subagent roster listens for on the extension event bus
// (stablyai/orca#42448, root cause stablyai/orca#38210): one started event adds a row and a
// terminal event retires it. Nothing in this runtime emitted these before, which is why task
// children stayed invisible in Orca native chat.
export type SubagentLifecycleStatus = "started" | "completed" | "failed" | "aborted"

export type SubagentLifecycleEvent = {
  readonly id: string
  readonly status: SubagentLifecycleStatus
  readonly agent?: string
  readonly description?: string
  readonly mode?: "workflow"
  readonly parentWorkflowRunId?: string
  readonly success?: boolean
  readonly state?: "stopped"
}

// cancelled and interrupted are user- or host-driven stops, so they retire the row as aborted
// rather than failed; lost is an unconfirmed death, which the consumer renders as failed.
export function mapTerminalTaskStatus(
  status: TaskStatus,
): { readonly status: SubagentLifecycleStatus; readonly success?: boolean; readonly state?: "stopped" } | undefined {
  switch (status) {
    case "completed":
      return { status: "completed", success: true }
    case "error":
    case "lost":
      return { status: "failed", success: false }
    case "cancelled":
    case "interrupted":
      return { status: "aborted", state: "stopped" }
    default:
      return undefined
  }
}

export interface SubagentLifecycleEmitterDeps {
  readonly events?: SenpiExtensionAPI["events"]
  // One host process serves many sessions and each session's roster is its own, so emission
  // stays scoped to THIS session's direct children; undefined means fail closed, matching
  // scopedRecords() in status-ui.ts.
  readonly sessionId: () => string | undefined
  readonly logger?: { readonly warn: (message: string, details?: unknown) => void }
}

export interface SubagentLifecycleEmitter {
  readonly observe: (change: StoreMutation) => void
  readonly dispose: () => void
}

export function createSubagentLifecycleEventEmitter(deps: SubagentLifecycleEmitterDeps): SubagentLifecycleEmitter {
  const events = deps.events
  if (!events) return { observe: () => undefined, dispose: () => undefined }
  // lastEmitted gives exactly-once edges without a second stream: replace/mutate can replay a
  // terminal record (reconciliation does), and a revived settled child must emit started again.
  const lastEmitted = new Map<string, SubagentLifecycleStatus>()
  const isTerminalEdge = (status: SubagentLifecycleStatus): boolean => status !== "started"
  const emit = (event: SubagentLifecycleEvent): void => {
    try {
      events.emit("task:subagent:lifecycle", event)
    } catch (error) {
      // A listener that throws must not reach the store write that produced this edge.
      deps.logger?.warn("omo-senpi task subagent lifecycle event failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const baseEvent = (record: TaskRecord): Omit<SubagentLifecycleEvent, "status"> => ({
    id: record.task_id,
    agent: record.agent_type ?? record.category ?? "task",
    description: record.task_summary ?? record.description ?? record.name ?? record.task_id,
    ...(record.owner?.kind === "dag" ? { mode: "workflow" as const, parentWorkflowRunId: record.owner.runId } : {}),
  })
  return {
    observe: (change) => {
      const record = change.record
      if (record === null) {
        // Expunged or tombstoned while still live on the roster: retire it so no row leaks.
        if (lastEmitted.get(change.taskId) === "started")
          emit({ id: change.taskId, status: "aborted", state: "stopped" })
        lastEmitted.delete(change.taskId)
        return
      }
      if (record.parent_session_id !== deps.sessionId()) return
      const previous = lastEmitted.get(record.task_id)
      if (isTerminalStatus(record.status)) {
        if (previous !== undefined && isTerminalEdge(previous)) return
        const mapped = mapTerminalTaskStatus(record.status)
        if (mapped === undefined) return
        emit({ ...baseEvent(record), ...mapped })
        lastEmitted.set(record.task_id, mapped.status)
        return
      }
      // A paused-first observation (a child suspended before its running write was seen) still
      // deserves its row.
      if (previous === "started") return
      emit({ ...baseEvent(record), status: "started" })
      lastEmitted.set(record.task_id, "started")
    },
    dispose: () => {
      lastEmitted.clear()
    },
  }
}
