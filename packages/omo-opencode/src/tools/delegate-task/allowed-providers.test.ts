declare const require: NodeJS.Require

const { describe, test, expect, beforeEach, afterEach, spyOn, mock } = require("bun:test")

import type { ToolContextWithMetadata } from "./types"
import type { ParentContext } from "./executor-types"
import * as executor from "./executor"

// omo#10378: delegate-task holds every route - category and subagent, the unstable-agent path, background and sync -
// to task.allowedProviders, read live, and cuts the fallback chain it hands on to the listed providers.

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

const CHAIN = [
  { providers: ["opengateway"], model: "glm-5.3" },
  { providers: ["opencodex"], model: "glm-5.3" },
]

function setUp(categoryModel: { providerID: string; modelID: string } | undefined) {
  spyOn(executor, "resolveSkillContent").mockResolvedValue({ content: undefined, contents: undefined, error: null })
  spyOn(executor, "resolveParentContext").mockResolvedValue(parentContext)
  spyOn(executor, "resolveCategoryExecution").mockResolvedValue({
    agentToUse: "sisyphus-junior",
    categoryModel,
    categoryPromptAppend: undefined,
    maxPromptTokens: undefined,
    modelInfo: undefined,
    actualModel: categoryModel === undefined ? undefined : `${categoryModel.providerID}/${categoryModel.modelID}`,
    isUnstableAgent: false,
    fallbackChain: CHAIN,
  })
  spyOn(executor, "resolveSubagentExecution").mockResolvedValue({
    agentToUse: "explore",
    categoryModel,
    fallbackChain: CHAIN,
  })
  const launched: unknown[][] = []
  spyOn(executor, "executeBackgroundTask").mockImplementation(async (...args: unknown[]) => {
    launched.push(args)
    return "launched"
  })
  spyOn(executor, "executeSyncTask").mockImplementation(async (...args: unknown[]) => {
    launched.push(args)
    return "ran"
  })
  const { createDelegateTask } = require("./tools")
  const tool = createDelegateTask({
    directory: "/tmp",
    manager: {},
    client: { config: { get: async () => ({ data: {} }) } },
    loadCurrentModelConfig: () => ({
      agents: undefined,
      categories: undefined,
      task: { allowedProviders: ["opencodex"] },
    }),
  })
  return { tool, launched }
}

describe("delegate-task under task.allowedProviders", () => {
  beforeEach(() => {
    mock.restore()
    clearRequireCache("./tools")
  })
  afterEach(() => {
    mock.restore()
    clearRequireCache("./tools")
  })

  test.each([
    ["a category", { category: "quick" }],
    ["a subagent", { subagent_type: "explore" }],
  ])(
    "#given %s resolving to an unlisted provider #when delegated #then it is refused and nothing launches",
    async (_case, target) => {
      const { tool, launched } = setUp({ providerID: "opengateway", modelID: "deepseek/deepseek-v4-pro" })
      const result: string = await tool.execute(
        { description: "d", prompt: "p", run_in_background: true, ...target },
        ctx(),
      )
      expect(result).toContain('"opengateway"')
      expect(result).toContain("task.allowedProviders")
      expect(launched).toEqual([])
    },
  )

  test("#given a route with no resolved model #when delegated under the allowlist #then it is refused", async () => {
    const { tool, launched } = setUp(undefined)
    const result: string = await tool.execute(
      { description: "d", prompt: "p", run_in_background: false, category: "quick" },
      ctx(),
    )
    expect(result).toContain("task.allowedProviders")
    expect(launched).toEqual([])
  })

  test.each([true, false])(
    "#given a listed provider #when delegated (background %p) #then it launches with only listed fallbacks",
    async (background) => {
      const { tool, launched } = setUp({ providerID: "opencodex", modelID: "glm-5.3" })
      await tool.execute(
        { description: "d", prompt: "p", run_in_background: background, subagent_type: "explore" },
        ctx(),
      )
      const args = launched[0] ?? []
      const chain = args.find((arg) => Array.isArray(arg))
      expect(chain).toEqual([{ providers: ["opencodex"], model: "glm-5.3" }])
    },
  )
})
