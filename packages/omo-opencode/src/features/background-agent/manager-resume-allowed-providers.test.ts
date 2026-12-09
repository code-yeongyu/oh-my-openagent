import { afterEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

// omo#10378 security contract: a background continuation is held to the caller's current task.allowedProviders.
// A child started while unrestricted is not resumed on, and cannot later fall back to, a provider the allowlist dropped.

type Internals = { tasks: Map<string, BackgroundTask> }

const fixtures: Array<{ manager: BackgroundManager; directory: string }> = []

afterEach(async () => {
  mock.restore()
  releaseAllPromptAsyncReservationsForTesting()
  for (const { manager, directory } of fixtures.splice(0)) {
    await manager.shutdown()
    rmSync(directory, { recursive: true, force: true })
  }
})

function completedChild(model: BackgroundTask["model"]) {
  const directory = mkdtempSync(join(tmpdir(), "omo-resume-allowlist-"))
  const promptAsync = mock(async () => ({ data: {} }))
  const manager = new BackgroundManager({
    pluginContext: unsafeTestValue<PluginInput>({
      directory,
      client: {
        session: {
          status: async () => ({ data: {} }),
          promptAsync,
          abort: async () => ({}),
          messages: async () => ({ data: [] }),
        },
      },
    }),
    config: { defaultConcurrency: 1 },
    enableParentSessionNotifications: false,
    log: mock(() => {}),
  })
  fixtures.push({ manager, directory })
  const task: BackgroundTask = {
    id: "bg_child",
    sessionId: "ses_child",
    agent: "sisyphus-junior",
    status: "completed",
    description: "child",
    prompt: "original",
    parentSessionId: "ses_parent",
    parentMessageId: "msg_parent",
    completedAt: new Date(),
    ...(model === undefined ? {} : { model }),
    fallbackChain: [
      { providers: ["opengateway"], model: "glm-5.3" },
      { providers: ["opengateway", "opencodex"], model: "glm-5.4" },
    ],
  }
  unsafeTestValue<Internals>(manager).tasks.set(task.id, task)
  return { manager, task, promptAsync }
}

const resumeInput = {
  sessionId: "ses_child",
  prompt: "continue",
  parentSessionId: "ses_parent",
  parentMessageId: "msg_next",
  allowedProviders: ["opencodex"],
}

// One event-loop turn drains the admission and prompt-gate microtasks without a timed sleep.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

describe("BackgroundManager.resume under task.allowedProviders", () => {
  test.each([
    ["a provider the allowlist dropped", { providerID: "opengateway", modelID: "glm-5.3" }],
    ["no recorded model", undefined],
  ])("#given a child on %s #when resumed #then it is refused and no prompt is sent", async (_case, model) => {
    const { manager, task, promptAsync } = completedChild(model)

    await expect(manager.resume(resumeInput)).rejects.toThrow("task.allowedProviders")
    await settle()

    expect(promptAsync).not.toHaveBeenCalled()
    expect(task.status).toBe("completed")
  })

  test("#given a child on a listed provider #when resumed #then it runs with only listed fallbacks", async () => {
    const { manager, task, promptAsync } = completedChild({ providerID: "opencodex", modelID: "glm-5.3" })

    await manager.resume(resumeInput)
    await settle()

    expect(promptAsync).toHaveBeenCalledTimes(1)
    expect(task.fallbackChain).toEqual([{ providers: ["opencodex"], model: "glm-5.4" }])
  })
})
