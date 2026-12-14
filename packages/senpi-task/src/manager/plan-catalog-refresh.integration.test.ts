import { afterEach, describe, expect, test } from "bun:test"

import { ModelRegistry, ModelRuntime } from "@code-yeongyu/senpi"
import type { OmoConfig } from "@oh-my-opencode/omo-config-core"

import { createTaskChildPlanner } from "../../../omo-senpi/src/components/task/planner"
import { refreshableModelCatalog } from "../senpi/catalog-refresh"
import { baseSpec, cleanupProjects, makeManager } from "./__fixtures__/manager-fakes"

// #16731. An extension-registered provider whose stored catalog predates its gateway's model list is refused
// at spawn ("model registry does not serve") until its catalog is refreshed. The real planner runs over a real
// senpi registry whose `router` provider serves a model only after a refresh; the spawn must confirm the miss
// against one refresh before it refuses.

afterEach(cleanupProjects)

function chatModel(id: string) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 16_000,
    maxTokens: 4096,
  }
}

async function routerWorld(served: string[]) {
  const gateway = { served: ["flash"] }
  // One senpi refresh runs the hook twice: a cache-only phase, then the network phase that asks the gateway.
  const gatewayFetches: string[] = []
  const runtime = ModelRuntime.createSync({ modelsPath: null })
  const registry = new ModelRegistry(runtime)
  await runtime.registerProvider("router", {
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "router-test-key",
    api: "openai-completions",
    models: [chatModel("flash")],
    refreshModels: async (context) => {
      if (!context.allowNetwork) return ["flash"].map(chatModel)
      gatewayFetches.push(context.force === true ? "forced" : "fresh-window")
      return gateway.served.map(chatModel)
    },
  })
  gatewayFetches.length = 0
  // The gateway publishes its new ids after the provider's catalog was stored.
  gateway.served = served
  return { registry, gatewayFetches }
}

function managerFor(config: OmoConfig, registry: ModelRegistry) {
  return makeManager({
    planner: (spec) => createTaskChildPlanner(config, {}, () => registry)(spec),
    modelCatalog: () => refreshableModelCatalog(registry),
  })
}

describe("spawn planning confirms a model_unavailable miss against one catalog refresh (#16731)", () => {
  test.each([
    ["a category pinned to", { category: "quick" }],
    ["an explicit pin of", { category: undefined, model: "router/flash-1017" }],
  ] as const)(
    "#given %s a model only the refreshed router catalog lists #when the task spawns #then it starts on that model after one gateway fetch",
    async (_label, target) => {
      // given
      const { registry, gatewayFetches } = await routerWorld(["flash", "flash-1017"])
      expect(registry.find("router", "flash-1017")).toBeUndefined()
      const { manager } = managerFor({ categories: { quick: { models: ["router/flash-1017"] } } }, registry)

      // when
      const result = await manager.start(baseSpec(target))

      // then
      expect(result).toMatchObject({
        kind: "started",
        resolved_model: { provider: "router", model_id: "flash-1017" },
      })
      expect(gatewayFetches).toEqual(["forced"])
    },
  )

  test("#given a pinned model the router does not serve even after a refresh #when the task spawns #then it is refused with the registry error after exactly one gateway fetch", async () => {
    // given
    const { registry, gatewayFetches } = await routerWorld(["flash"])
    const config: OmoConfig = { categories: { quick: { models: ["router/ghost"] } } }
    const { manager } = managerFor(config, registry)

    // when
    const result = await manager.start(baseSpec())

    // then: the same refusal a plan without any refresh gives
    const unrefreshed = createTaskChildPlanner(config, {}, () => registry)(baseSpec())
    expect(unrefreshed).toMatchObject({ kind: "error", error: { code: "model_unavailable" } })
    if (unrefreshed.kind !== "error") throw new Error("expected the direct plan to refuse")
    expect(result).toEqual({ kind: "plan_unresolved", error: unrefreshed.error })
    expect(gatewayFetches).toEqual(["forced"])
  })

  test("#given a model the stored catalog already lists #when the task spawns #then no refresh runs", async () => {
    // given
    const { registry, gatewayFetches } = await routerWorld(["flash"])
    const { manager } = managerFor({ categories: { quick: { models: ["router/flash"] } } }, registry)

    // when
    const result = await manager.start(baseSpec())

    // then
    expect(result).toMatchObject({ kind: "started", resolved_model: { provider: "router", model_id: "flash" } })
    expect(gatewayFetches).toEqual([])
  })
})
