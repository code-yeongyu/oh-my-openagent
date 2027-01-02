import { expect, test } from "bun:test"
import type { ToolDefinition } from "@code-yeongyu/senpi"
import { createFakeManager } from "../task/__fixtures__/task-tool-fakes"
import { engineSession } from "../task/__fixtures__/engine-session"
import { createTaskOutputTool } from "../output/output"
import { createTaskCancelTool } from "./cancel"
import { createTaskSendTool } from "./send"

const manager = createFakeManager({
  cancelTask: async () => ({ kind: "not_found", reason: "No such child" }),
  sendToTask: async () => ({ kind: "not_found", reason: "No such child", suggestion: "Start a task" }),
})

// The task control family shares this engine boundary: read misses are data, refused actions fail.
for (const scenario of [
  {
    tool: createTaskSendTool({ manager }),
    args: { to: "missing", message: "Continue" },
    kind: "not_found",
    error: true,
  },
  {
    tool: createTaskSendTool({ manager }),
    args: { to: "missing", message: { type: "shutdown_request" } },
    kind: "invalid_arguments",
    error: true,
  },
  ...(
    [
      { kind: "unresponsive", task_id: "st_fixture", retryable: true, reason: "Nothing was sent" },
      { kind: "capacity_deferred", task_id: "st_fixture", reason: "Retry explicitly" },
      { kind: "not_continuable", task_id: "st_fixture", reason: "Cannot continue", suggestion: "Start another task" },
      { kind: "one_shot_agent", task_id: "st_fixture", agent: "fixture", message: "Cannot steer this agent" },
    ] satisfies Awaited<ReturnType<typeof manager.sendToTask>>[]
  ).map((outcome) => ({
    tool: createTaskSendTool({ manager: createFakeManager({ sendToTask: async () => outcome }) }),
    args: { to: "st_fixture", message: "Continue" },
    kind: outcome.kind,
    error: true,
  })),
  { tool: createTaskCancelTool({ manager }), args: {}, kind: "invalid_arguments", error: true },
  { tool: createTaskCancelTool({ manager }), args: { task_id: "missing" }, kind: "not_found", error: true },
  { tool: createTaskOutputTool({ manager, stateDir: "/unused" }), args: {}, kind: "invalid_arguments", error: true },
  {
    tool: createTaskOutputTool({ manager, stateDir: "/unused" }),
    args: { task_id: "missing" },
    kind: "not_found",
    error: false,
  },
]) {
  test(`#given ${scenario.tool.name} ${scenario.kind} #when the agent calls it #then the persisted error mark is ${scenario.error}`, async () => {
    // given / when
    const run = await engineSession(scenario.tool as ToolDefinition, scenario.args)
    // then
    expect(run.messages[0]?.details).toMatchObject({ kind: scenario.kind })
    expect(run.messages[0]?.isError).toBe(scenario.error)
    expect(run.events.find((event) => event.type === "tool_execution_end")).toMatchObject({ isError: scenario.error })
  })
}
