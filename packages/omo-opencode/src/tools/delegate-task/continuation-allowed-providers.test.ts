declare const require: NodeJS.Require

const { describe, test, expect, beforeEach, afterEach, spyOn, mock } = require("bun:test")

import type { ToolContextWithMetadata } from "./types"
import type { ParentContext } from "./executor-types"
import * as executor from "./executor"

// omo#10378: a task_id continuation is held to the task.allowedProviders in force at the time of the call. A child
// started while unrestricted must not be continued on a provider the allowlist has since dropped.

const runtimeRequire = require as NodeJS.Require & { cache?: Record<string, unknown> }
const clearRequireCache = (modulePath: string): void => {
  const resolvedPath = runtimeRequire.resolve(modulePath)
  if (runtimeRequire.cache?.[resolvedPath]) delete runtimeRequire.cache[resolvedPath]
}

const parentContext: ParentContext = {
  sessionID: "ses_parent",
  messageID: "msg_parent",
  agent: "sisyphus",
  model: { providerID: "opencodex", modelID: "glm-5.3" },
}

const ctx = (): ToolContextWithMetadata => ({
  sessionID: "ses_parent",
  messageID: "msg_parent",
  agent: "sisyphus",
  abort: new AbortController().signal,
  callID: "call_1",
  metadata: async () => {},
})

const args = { task_id: "ses_child", prompt: "continue", description: "d", load_skills: [], run_in_background: false }

function childClient(resumeModel: { providerID: string; modelID: string } | undefined) {
  const prompts: unknown[] = []
  const record = async (input: unknown) => {
    prompts.push(input)
    return {}
  }
  const client = {
    session: {
      messages: async () => ({
        data: [
          {
            info: {
              id: "msg_1",
              role: "user",
              agent: "sisyphus-junior",
              ...(resumeModel ? { model: resumeModel } : {}),
            },
          },
          { info: { id: "msg_2", role: "assistant", finish: "end_turn" }, parts: [{ type: "text", text: "done" }] },
        ],
      }),
      prompt: record,
      promptAsync: record,
      status: async () => ({ data: {} }),
    },
  }
  return { client, prompts }
}

const syncDeps = {
  pollSyncSession: async () => null,
  fetchSyncResult: async () => ({ ok: true as const, textContent: "Result" }),
}

describe("task continuations under task.allowedProviders", () => {
  beforeEach(() => {
    mock.restore()
    clearRequireCache("./tools")
  })
  afterEach(() => {
    mock.restore()
    clearRequireCache("./tools")
  })

  test("#given a child recorded on a provider the allowlist dropped #when continued sync #then no prompt is sent", async () => {
    const { executeSyncContinuation } = require("./sync-continuation")
    const { client, prompts } = childClient({ providerID: "opengateway", modelID: "glm-5.3" })

    const result: string = await executeSyncContinuation(
      args,
      ctx(),
      { client, allowedProviders: ["opencodex"] },
      parentContext,
      syncDeps,
    )

    expect(result).toContain('"opengateway"')
    expect(result).toContain("task.allowedProviders")
    expect(prompts).toEqual([])
  })

  test("#given a child whose model cannot be recovered #when continued sync under the allowlist #then no prompt is sent", async () => {
    const { executeSyncContinuation } = require("./sync-continuation")
    const { client, prompts } = childClient(undefined)

    const result: string = await executeSyncContinuation(
      args,
      ctx(),
      { client, allowedProviders: ["opencodex"] },
      parentContext,
      syncDeps,
    )

    expect(result).toContain("task.allowedProviders")
    expect(prompts).toEqual([])
  })

  test("#given a child on a listed provider #when continued sync #then the prompt goes out on that model", async () => {
    const { executeSyncContinuation } = require("./sync-continuation")
    const { client, prompts } = childClient({ providerID: "opencodex", modelID: "glm-5.3" })

    await executeSyncContinuation(args, ctx(), { client, allowedProviders: ["opencodex"] }, parentContext, syncDeps)

    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toMatchObject({ body: { model: { providerID: "opencodex", modelID: "glm-5.3" } } })
  })

  test.each([true, false])(
    "#given the allowlist narrowed after tool creation #when the task tool continues a child (background %p) #then the live allowlist reaches the continuation",
    async (background) => {
      spyOn(executor, "resolveSkillContent").mockResolvedValue({ content: undefined, contents: undefined, error: null })
      spyOn(executor, "resolveParentContext").mockResolvedValue(parentContext)
      const seen: unknown[] = []
      spyOn(executor, "executeBackgroundContinuation").mockImplementation(async (...callArgs: unknown[]) => {
        seen.push((callArgs[2] as { allowedProviders?: unknown }).allowedProviders)
        return "continued"
      })
      spyOn(executor, "executeSyncContinuation").mockImplementation(async (...callArgs: unknown[]) => {
        seen.push((callArgs[2] as { allowedProviders?: unknown }).allowedProviders)
        return "continued"
      })
      let allowedProviders: string[] | undefined
      const { createDelegateTask } = require("./tools")
      const tool = createDelegateTask({
        directory: "/tmp",
        manager: {},
        client: { config: { get: async () => ({ data: {} }) } },
        loadCurrentModelConfig: () => ({ agents: undefined, categories: undefined, task: { allowedProviders } }),
      })

      allowedProviders = ["opencodex"]
      await tool.execute({ ...args, run_in_background: background }, ctx())

      expect(seen).toEqual([["opencodex"]])
    },
  )
})
