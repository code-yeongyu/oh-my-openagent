import { describe, expect, test } from "bun:test"

import type { OmoConfig } from "@oh-my-opencode/omo-config-core"
import type { SenpiModelPort } from "@oh-my-opencode/senpi-task"

import { resolveFactsModel } from "./facts-model"
import { resolveMemoryModelAfterRefresh } from "./model-resolution-recheck"
import { resolveReflectionModel } from "./worker/resolve-model"

// #16732: the reflection/facts category pins a model only the refreshed extension catalog lists.
const config: OmoConfig = { categories: { quick: { models: ["router/flash-1017"] } } }

function staleRegistry(refreshedModels: readonly SenpiModelPort[]) {
  let models: readonly SenpiModelPort[] = [{ provider: "anthropic", id: "claude-haiku-5-5" }]
  let refreshes = 0
  const registry = {
    getAvailable: () => models,
    find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
    modelRuntime: {
      refresh: async () => {
        refreshes += 1
        models = [...models, ...refreshedModels]
        return { errors: new Map() }
      },
    },
  }
  return { registry, refreshes: () => refreshes }
}

describe("resolveMemoryModelAfterRefresh (#16732)", () => {
  test("#given a reflection category model only the refreshed catalog lists #when resolved #then it resolves to that model, not a model beyond the category", async () => {
    // given
    const world = staleRegistry([{ provider: "router", id: "flash-1017" }])
    const stale = resolveReflectionModel("quick", config, world.registry)
    expect(stale).not.toMatchObject({ kind: "resolved", model: "router/flash-1017" })

    // when
    const result = await resolveMemoryModelAfterRefresh({
      resolve: () => resolveReflectionModel("quick", config, world.registry),
      registry: world.registry,
      env: {},
    })

    // then
    expect(result).toMatchObject({ kind: "resolved", model: "router/flash-1017" })
    expect(result).not.toHaveProperty("source")
    expect(world.refreshes()).toBe(1)
  })

  test("#given a facts category model only the refreshed catalog lists #when resolved #then facts get that model instead of skipping", async () => {
    // given
    const world = staleRegistry([{ provider: "router", id: "flash-1017" }])
    const resolve = () => resolveFactsModel(config, world.registry, undefined, "agent-test")
    expect(resolve()).toMatchObject({ kind: "category_unavailable", cause: "model_unavailable" })

    // when
    const result = await resolveMemoryModelAfterRefresh({ resolve, registry: world.registry, env: {} })

    // then
    expect(result).toMatchObject({ kind: "resolved", model: "router/flash-1017" })
  })

  test("#given a category model the refresh still does not list #when resolved #then the first answer stands after one refresh", async () => {
    // given
    const world = staleRegistry([])
    const resolve = () => resolveFactsModel(config, world.registry, undefined, "agent-test")

    // when
    const result = await resolveMemoryModelAfterRefresh({ resolve, registry: world.registry, env: {} })

    // then
    expect(result).toEqual(resolve())
    expect(world.refreshes()).toBe(1)
  })
})
