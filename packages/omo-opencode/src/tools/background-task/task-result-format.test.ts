import { describe, expect, test } from "bun:test"

import type { BackgroundTask } from "../../features/background-agent"
import type { BackgroundOutputClient } from "./clients"
import { formatTaskResult } from "./task-result-format"

function createTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: "task-1",
    sessionId: "ses-1",
    parentSessionId: "main-1",
    parentMessageId: "msg-1",
    description: "background task",
    prompt: "do work",
    agent: "test-agent",
    status: "completed",
    startedAt: new Date("2026-01-01T00:00:00.000Z"),
    completedAt: new Date("2026-01-01T00:00:05.000Z"),
    ...overrides,
  }
}

describe("formatTaskResult", () => {
  test("returns assistant session errors instead of masking them as success text", async () => {
    const task = createTask()
    const client: BackgroundOutputClient = {
      session: {
        messages: async () => ({
          data: [
            {
              info: {
                role: "assistant",
                time: { created: 1 },
                error: { data: { message: "Forbidden: Selected provider is forbidden" } },
              },
              parts: [],
            },
          ],
        }),
      },
    }

    const output = await formatTaskResult(task, client)

    expect(output).toContain("Session error")
    expect(output).toContain("Forbidden: Selected provider is forbidden")
  })

  test("marks a completed task with no text output as an empty result instead of a plain success body", async () => {
    //#given
    const task = createTask({ id: "task-empty", sessionId: "ses-empty" })
    const client: BackgroundOutputClient = {
      session: {
        messages: async () => ({
          data: [{ info: { role: "assistant", time: { created: 1 } }, parts: [{ type: "tool", tool: "bash" }] }],
        }),
      },
    }

    //#when
    const output = await formatTaskResult(task, client)

    //#then
    expect(output).toContain("Empty result: the task's new messages contain no text output.")
    expect(output).not.toContain("(No text output)")
  })
})
