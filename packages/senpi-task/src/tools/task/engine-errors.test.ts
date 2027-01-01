import { describe, expect, test } from "bun:test"
import type { StartResult } from "../../manager"
import { renderTaskResultComponent } from "./renderers"
import type { TaskToolDetails } from "./types"
import { createTaskTool } from "./tool"
import { createFakeManager, makeDeps, makeRecord } from "./__fixtures__/task-tool-fakes"
import { engineSession } from "./__fixtures__/engine-session"
import { heldManager } from "./__fixtures__/held-manager"

const refused: StartResult = {
  kind: "plan_unresolved",
  error: { code: "unknown_target", message: "Unknown fixture agent" },
}
const started: StartResult = {
  kind: "started",
  task_id: "st_fixture",
  name: "fixture",
  status: "running",
  run_epoch: 0,
}

// This owner test observes the installed engine, not only the extension's return value: a lost
// error flag otherwise paints a refusal as done and persists a successful toolResult.
describe("task refusals through the real agent loop", () => {
  for (const beforeCreation of [false, true]) {
    for (const [total, background] of [
      [0, false],
      [1, false],
      [2, false],
      [0, true],
      [1, true],
      [2, true],
    ] as const) {
      test(`#given Stop ${beforeCreation ? "before" : "during"} creation, batch size ${total}, background=${background} #then only a retained child counts as started`, async () => {
        // given
        const h = heldManager(beforeCreation)
        const tool = createTaskTool(
          makeDeps(h.manager, {
            resolveAncestry: () => ({ rootSessionId: "root", depth: 0 }),
          }),
        )
        const item = { prompt: "Inspect retained input", category: "quick" }
        // when
        const run = await engineSession(tool, {
          ...(total === 0 ? item : { tasks: Array.from({ length: total }, () => item) }),
          run_in_background: background,
        })
        // then
        const records = h.manager.list({ scope: "all" }).map(({ record }) => record)
        expect(records).toHaveLength(beforeCreation ? 0 : 1)
        expect(h.creations()).toBe(beforeCreation ? 0 : 1)
        expect(h.child.promptCalls).toBe(0)
        expect(h.held).toHaveLength(beforeCreation ? 0 : 1)
        const message = run.messages[0]
        expect(message?.isError).toBe(beforeCreation)
        expect(run.hooks[0]).toMatchObject({ isError: beforeCreation })
        expect(run.events.find((event) => event.type === "tool_execution_end")).toMatchObject({
          isError: beforeCreation,
        })
        if (total > 0) expect(message?.details).toMatchObject({ started: beforeCreation ? 0 : 1, total })
        if (beforeCreation) return
        const record = records[0]
        if (record === undefined) throw new Error("missing retained task")
        expect(record.status).toBe("paused")
        expect(message?.details).toMatchObject({ task_id: record.task_id, status: "paused" })
        const heldPrompt = h.held[0]
        expect(heldPrompt).toContain(item.prompt)
        const terminal = h.manager.waitFor(record.task_id)
        await h.manager.resumePausedTask?.(record.task_id, {
          parentSessionId: "root",
          parentPauseSeq: 1,
          runRef: { kind: "task", id: record.task_id },
          resumeId: "resume-once",
          childSeqCutoff: 4,
          resumeCredential: h.barrier.resume("root", 1, "resume-once"),
        })
        h.child.lastText.value = "Retained task finished"
        h.child.resolvePrompt()
        h.child.emit({ type: "agent_end" })
        expect(await terminal).toMatchObject({
          task_id: record.task_id,
          status: "completed",
          final_response: "Retained task finished",
        })
        expect(h.resumed()).toBe(1)
        expect(h.creations()).toBe(1)
        expect(h.child.promptTexts).toEqual([heldPrompt])
      })
    }
  }

  for (const scenario of [
    { name: "missing prompt", args: { category: "quick" }, status: "invalid_arguments", start: refused },
    {
      name: "unknown agent",
      args: { prompt: "Inspect", subagent_type: "missing" },
      status: "plan_error",
      start: refused,
    },
    {
      name: "refused tools",
      args: { prompt: "Inspect", category: "quick", tools: ["fixture_tool"] },
      status: "denied",
      start: refused,
    },
    {
      name: "depth refusal",
      args: { prompt: "Inspect", category: "quick" },
      status: "denied",
      start: { kind: "depth_denied", reason: "Depth exceeded", child_depth: 2, max_depth: 1 } satisfies StartResult,
    },
    {
      name: "residency refusal",
      args: { prompt: "Inspect", category: "quick" },
      status: "residency_denied",
      start: { kind: "residency_denied", reason: "No resident slot", cause: "lease" } satisfies StartResult,
    },
    {
      name: "failed start",
      args: { prompt: "Inspect", category: "quick" },
      status: "error",
      start: {
        kind: "start_failed",
        task_id: "st_failed",
        name: "failed",
        execution_mode: "in-process",
        model: "fixture/model",
        run_in_background: false,
        error_message: "Runner could not start",
        failure_kind: "session-create-failed",
      } satisfies StartResult,
    },
  ]) {
    test(`#given ${scenario.name} #when task refuses #then the record, hook, event and next model turn retain the error`, async () => {
      // given
      let starts = 0
      const tool = createTaskTool(
        makeDeps(
          createFakeManager({
            start: async () => {
              starts++
              return scenario.start
            },
          }),
        ),
      )
      // when
      const run = await engineSession(tool, scenario.args)
      // then
      const message = run.messages[0]
      expect(message?.details).toMatchObject({ status: scenario.status, mode: "spawn" })
      expect(message?.isError).toBe(true)
      expect(run.events.find((event) => event.type === "tool_execution_end")).toMatchObject({
        isError: true,
        result: { content: message?.content, details: message?.details },
      })
      expect(run.hooks[0]).toMatchObject({ isError: true, content: message?.content, details: message?.details })
      expect(JSON.stringify(run.modelInputs[1])).toContain(JSON.stringify(message?.content[0]))
      expect(run.calls).toBe(2)
      expect(starts).toBe(["missing prompt", "refused tools"].includes(scenario.name) ? 0 : 1)
    })
  }

  for (const background of [false, true]) {
    for (const [total, count] of [
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
      [2, 2],
    ] as const) {
      test(`#given ${count}/${total} starts, background=${background} #when a batch settles #then only zero starts is a tool error`, async () => {
        // given
        let index = 0
        const tool = createTaskTool(
          makeDeps(
            createFakeManager({
              start: async () => (index++ < count ? { ...started, task_id: `st_${index}` } : refused),
              waitFor: async (task_id) => makeRecord({ task_id, status: "completed", final_response: "finished" }),
            }),
          ),
        )
        // when
        const run = await engineSession(tool, {
          tasks: Array.from({ length: total }, (_, index) => ({ prompt: `Task ${index}`, category: "quick" })),
          run_in_background: background,
        })
        // then
        const message = run.messages[0]
        expect(message?.isError).toBe(count === 0)
        expect(message?.details).toMatchObject({ started: count, total })
        const text = message?.content[0]
        expect(text?.type === "text" && text.text.startsWith(`${count} of ${total} tasks started.`)).toBe(true)
        if (count < total) expect(text?.type === "text" && text.text).toContain("Unknown fixture agent")
        const rows = renderTaskResultComponent(message?.details as TaskToolDetails, {
          fg: (_color, text) => text,
          italic: (text) => text,
        }).render(120)
        expect(rows[0]?.startsWith(`${count} of ${total} tasks started.`)).toBe(true)
        expect(run.events.find((event) => event.type === "tool_execution_end")).toMatchObject({ isError: count === 0 })
      })
    }
  }
})
