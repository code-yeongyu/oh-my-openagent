import { describe, expect, spyOn, test } from "bun:test"
import { OmoConfigSchema, OmoTaskSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { mapOmoConfigAgents, RpcProcessRunner, type ChildModelRegistry } from "@oh-my-opencode/senpi-task"

import { buildRespawnRunner } from "./engine-runners"
import { createTaskChildPlanner } from "./planner"
import { TaskRuntimeContext } from "./runtime-context"

// omo#10378: task.allowedProviders on every planned route - category, subagent, explicit model override, a subagent with
// a model override, the fallback chain and the fast sibling. Unset keeps today's routing.

const MODELS = [
  { provider: "opengateway", id: "deepseek/deepseek-v4-pro" },
  { provider: "opencodex", id: "deepseek/deepseek-v4-pro" },
  { provider: "opencodex", id: "glm-5.3" },
]
const registry = {
  getAvailable: () => MODELS,
  find: (provider: string, id: string) => MODELS.find((model) => model.provider === provider && model.id === id),
}

const chain = ["opengateway/deepseek/deepseek-v4-pro", "opencodex/deepseek/deepseek-v4-pro", "opencodex/glm-5.3"]
const gatewayOnly = ["opengateway/deepseek/deepseek-v4-pro"]

function plannerFor(allowedProviders?: readonly string[]) {
  const config = OmoConfigSchema.parse({
    categories: { work: { models: chain }, leak: { models: gatewayOnly } },
    agents: { worker: { models: chain }, leaker: { models: gatewayOnly } },
    ...(allowedProviders === undefined ? {} : { task: { allowedProviders } }),
  })
  const planner = createTaskChildPlanner(config, mapOmoConfigAgents(config), () => registry)
  return (target: { category?: string; subagent_type?: string; model?: string }) =>
    planner({ prompt: "go", parent_session_id: "parent", depth: 0, ...target })
}

const refusalOf = (result: ReturnType<ReturnType<typeof plannerFor>>): string =>
  result.kind === "error" ? result.error.message : `resolved ${result.kind === "resolved" ? result.plan.model : ""}`

describe("task.allowedProviders in the senpi planner", () => {
  test("#given no allowlist #when a category is planned #then today's first route is kept", () => {
    const result = plannerFor()({ category: "work" })
    expect(result.kind === "resolved" ? result.plan.model : result.kind).toBe("opengateway/deepseek/deepseek-v4-pro")
  })

  test("#given an allowlist #when a category chain starts on an unlisted provider #then it runs on the first listed one and its fallbacks stay listed", () => {
    const result = plannerFor(["opencodex"])({ category: "work" })
    if (result.kind !== "resolved") throw new Error(refusalOf(result))
    expect(result.plan.model).toBe("opencodex/deepseek/deepseek-v4-pro")
    expect(result.plan.fallback_models?.every((model) => model.provider === "opencodex")).toBe(true)
  })

  test("#given an allowlist #when a subagent chain starts on an unlisted provider #then it runs on a listed one", () => {
    const result = plannerFor(["opencodex"])({ subagent_type: "worker" })
    if (result.kind !== "resolved") throw new Error(refusalOf(result))
    expect(result.plan.model.startsWith("opencodex/")).toBe(true)
    expect((result.plan.fallback_models ?? []).every((model) => model.provider === "opencodex")).toBe(true)
  })

  test.each([
    ["a category with only unlisted models", { category: "leak" }],
    ["a subagent with only unlisted models", { subagent_type: "leaker" }],
    ["an explicit model override", { model: "opengateway/deepseek/deepseek-v4-pro:high" }],
    ["a subagent with a model override", { subagent_type: "worker", model: "opengateway/deepseek/deepseek-v4-pro" }],
  ])(
    "#given an allowlist #when %s is planned #then it is refused naming the provider, the model and the setting",
    (_case, target) => {
      const message = refusalOf(plannerFor(["opencodex"])(target))
      expect(message).toContain('"opengateway"')
      expect(message).toContain("opengateway/deepseek/deepseek-v4-pro")
      expect(message).toContain("task.allowedProviders")
    },
  )

  test("#given an allowlist #when a listed explicit model is planned #then it resolves", () => {
    const result = plannerFor(["opencodex"])({ model: "opencodex/glm-5.3" })
    expect(result.kind === "resolved" ? result.plan.model : refusalOf(result)).toBe("opencodex/glm-5.3")
  })

  test("#given an empty allowlist #when anything is planned #then it is refused", () => {
    expect(refusalOf(plannerFor([])({ category: "work" }))).toContain("task.allowedProviders")
  })
})

describe("task.allowedProviders on a revived process child", () => {
  test("#given a record whose chain lists an unlisted provider #when the respawn runner revives it #then only listed providers reach the child", async () => {
    const stopped = new Error("stop before spawning")
    const chains: (readonly string[] | undefined)[] = []
    const start = spyOn(RpcProcessRunner.prototype, "start").mockImplementation((spec) => {
      chains.push(spec.fallbackModels)
      return Promise.reject(stopped)
    })
    try {
      // The revived child is scoped to the parent registry's listed models (omo#16712), so the runtime carries one.
      const runtime = new TaskRuntimeContext("/project")
      runtime.captureFrom({ modelRegistry: registry as unknown as ChildModelRegistry })
      const runner = buildRespawnRunner({
        runtime,
        sharedParentTools: () => [],
        settings: OmoTaskSettingsSchema.parse({ process_runner: "child-process" }),
        platform: "darwin",
        agentDir: "/agent",
        listInstalledPackageRoots: () => [],
        allowedProviders: () => ["opencodex"],
        engineRefusesProviderRequests: () => true,
      })
      await expect(
        runner.start({
          task_id: "st_revived",
          cwd: "/project",
          state_dir: "/state",
          prompt: "",
          model: "opencodex/glm-5.3",
          fallbackModels: ["opengateway/deepseek/deepseek-v4-pro:high", "opencodex/deepseek/deepseek-v4-pro"],
          extensions: [],
        }),
      ).rejects.toBe(stopped)
      expect(chains).toEqual([["opencodex/deepseek/deepseek-v4-pro"]])
    } finally {
      start.mockRestore()
    }
  })
})
