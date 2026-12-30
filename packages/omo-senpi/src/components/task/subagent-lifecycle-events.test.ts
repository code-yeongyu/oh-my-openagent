import { describe, expect, test } from "bun:test"
import type { TaskRecord, TaskStatus } from "@oh-my-opencode/senpi-task"
import type { DagNodeId, DagRunId } from "../../../../senpi-task/src/dag/types"

import {
  createSubagentLifecycleEventEmitter,
  mapTerminalTaskStatus,
  type SubagentLifecycleEvent,
} from "./subagent-lifecycle-events"

function record(overrides: Partial<TaskRecord> & Pick<TaskRecord, "task_id" | "status">): TaskRecord {
  return {
    parent_session_id: "sess-1",
    root_session_id: "sess-1",
    depth: 1,
    residency_state: "resident",
    execution_mode: "in-process",
    model: "anthropic/claude-test",
    notify_on_terminal: false,
    notification: { run_epoch: 1, notified_epoch: 0 },
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    agent_type: "explore",
    description: "Child work",
    ...overrides,
  }
}

function harness(sessionId: string | undefined = "sess-1") {
  const emitted: SubagentLifecycleEvent[] = []
  const emitter = createSubagentLifecycleEventEmitter({
    events: {
      emit: (_name: string, data: unknown) => emitted.push(data as SubagentLifecycleEvent),
      on: () => () => undefined,
    },
    sessionId: () => sessionId,
  })
  return { emitter, emitted }
}

describe("createSubagentLifecycleEventEmitter", () => {
  describe("#given a fake event bus scoped to sess-1", () => {
    test("emits started with agent and description on the first write of a child record", () => {
      const { emitter, emitted } = harness()
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "pending" }) })
      expect(emitted).toEqual([{ id: "st_a", agent: "explore", description: "Child work", status: "started" }])
    })

    test("does not repeat started across a pending to running write", () => {
      const { emitter, emitted } = harness()
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "pending" }) })
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "running" }) })
      expect(emitted).toHaveLength(1)
    })

    test("falls back through description, name and task id for the label", () => {
      const { emitter, emitted } = harness()
      emitter.observe({
        taskId: "st_b",
        record: record({ task_id: "st_b", status: "running", description: undefined, name: "batch-1" }),
      })
      emitter.observe({
        taskId: "st_c",
        record: record({
          task_id: "st_c",
          status: "running",
          description: undefined,
          name: undefined,
          agent_type: undefined,
          category: "quick",
        }),
      })
      expect(emitted[0]?.description).toBe("batch-1")
      expect(emitted[1]?.description).toBe("st_c")
      expect(emitted[1]?.agent).toBe("quick")
    })

    test("falls back to the task agent when neither agent_type nor category is set", () => {
      const { emitter, emitted } = harness()
      emitter.observe({ taskId: "st_d", record: record({ task_id: "st_d", status: "running", agent_type: undefined }) })
      expect(emitted[0]?.agent).toBe("task")
    })

    test("tags a workflow child with mode and parentWorkflowRunId", () => {
      const { emitter, emitted } = harness()
      emitter.observe({
        taskId: "st_w",
        record: record({
          task_id: "st_w",
          status: "running",
          owner: { kind: "dag", runId: "run-7" as DagRunId, nodeId: "node-2" as DagNodeId, fingerprint: "fp" },
        }),
      })
      expect(emitted[0]).toMatchObject({ id: "st_w", mode: "workflow", parentWorkflowRunId: "run-7" })
    })

    test("ignores children of another session in the same host", () => {
      const { emitter, emitted } = harness()
      emitter.observe({
        taskId: "st_x",
        record: record({ task_id: "st_x", status: "running", parent_session_id: "sess-2" }),
      })
      expect(emitted).toEqual([])
    })

    test("fails closed when the session id is unknown", () => {
      const emitted: SubagentLifecycleEvent[] = []
      const emitter = createSubagentLifecycleEventEmitter({
        events: {
          emit: (_name: string, data: unknown) => emitted.push(data as SubagentLifecycleEvent),
          on: () => () => undefined,
        },
        sessionId: () => undefined,
      })
      emitter.observe({ taskId: "st_y", record: record({ task_id: "st_y", status: "running" }) })
      expect(emitted).toEqual([])
    })
  })

  describe("#given a live child that settles", () => {
    test("maps completed with success true", () => {
      const { emitter, emitted } = harness()
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "running" }) })
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "completed" }) })
      expect(emitted[1]).toEqual({
        id: "st_a",
        agent: "explore",
        description: "Child work",
        status: "completed",
        success: true,
      })
    })

    test("maps cancelled to aborted with state stopped", () => {
      const { emitter, emitted } = harness()
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "running" }) })
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "cancelled" }) })
      expect(emitted[1]).toMatchObject({ status: "aborted", state: "stopped" })
      expect(emitted[1]?.success).toBeUndefined()
    })

    test("maps error and lost to failed with success false", () => {
      const { emitter, emitted } = harness()
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "running" }) })
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "error", error_message: "boom" }) })
      expect(emitted[1]).toMatchObject({ status: "failed", success: false })
      emitter.observe({ taskId: "st_b", record: record({ task_id: "st_b", status: "running" }) })
      emitter.observe({ taskId: "st_b", record: record({ task_id: "st_b", status: "lost" }) })
      expect(emitted[3]).toMatchObject({ status: "failed", success: false })
    })

    test("suppresses a terminal write replayed through replace or mutate", () => {
      const { emitter, emitted } = harness()
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "running" }) })
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "completed" }) })
      emitter.observe({
        taskId: "st_a",
        record: record({ task_id: "st_a", status: "completed", updated_at: "2026-01-02T00:00:00.000Z" }),
      })
      expect(emitted.filter((event) => event.id === "st_a" && event.status === "completed")).toHaveLength(1)
    })

    test("emits started again when a settled child is revived", () => {
      const { emitter, emitted } = harness()
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "running" }) })
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "completed" }) })
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "running" }) })
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "completed" }) })
      expect(emitted.map((event) => event.status)).toEqual(["started", "completed", "started", "completed"])
    })

    test("retires a live child removed from the store as aborted and ignores removal after terminal", () => {
      const { emitter, emitted } = harness()
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "running" }) })
      emitter.observe({ taskId: "st_a", record: null })
      expect(emitted[1]).toMatchObject({ id: "st_a", status: "aborted", state: "stopped" })
      emitter.observe({ taskId: "st_b", record: record({ task_id: "st_b", status: "completed" }) })
      emitter.observe({ taskId: "st_b", record: null })
      expect(emitted.filter((event) => event.id === "st_b")).toHaveLength(1)
    })

    test("emits a terminal edge for a task whose started write was never observed", () => {
      const { emitter, emitted } = harness()
      emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "lost" }) })
      expect(emitted).toHaveLength(1)
      expect(emitted[0]).toMatchObject({ id: "st_a", status: "failed" })
    })

    test("emits started for a paused-first observation", () => {
      const { emitter, emitted } = harness()
      emitter.observe({
        taskId: "st_a",
        record: record({ task_id: "st_a", status: "paused", suspension_reason: "host_draining" }),
      })
      expect(emitted[0]?.status).toBe("started")
    })
  })

  describe("#given a host without the events bus or a throwing listener", () => {
    test("does nothing without an events bus", () => {
      const emitter = createSubagentLifecycleEventEmitter({ sessionId: () => "sess-1" })
      expect(() =>
        emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "running" }) }),
      ).not.toThrow()
      emitter.dispose()
    })

    test("contains a throwing listener and clears state on dispose", () => {
      const warnings: unknown[] = []
      const emitter = createSubagentLifecycleEventEmitter({
        events: {
          emit: () => {
            throw new Error("listener exploded")
          },
          on: () => () => undefined,
        },
        sessionId: () => "sess-1",
        logger: { warn: (message, details) => warnings.push([message, details]) },
      })
      expect(() =>
        emitter.observe({ taskId: "st_a", record: record({ task_id: "st_a", status: "running" }) }),
      ).not.toThrow()
      expect(warnings).toHaveLength(1)
      emitter.dispose()
    })
  })
})

describe("mapTerminalTaskStatus", () => {
  const cases: ReadonlyArray<[TaskStatus, SubagentLifecycleEvent["status"] | undefined]> = [
    ["completed", "completed"],
    ["error", "failed"],
    ["lost", "failed"],
    ["cancelled", "aborted"],
    ["interrupted", "aborted"],
    ["running", undefined],
    ["pending", undefined],
    ["paused", undefined],
  ]
  test("maps every terminal task status and rejects nonterminal ones", () => {
    for (const [status, expected] of cases) {
      expect(mapTerminalTaskStatus(status)?.status).toBe(expected)
    }
  })
})
