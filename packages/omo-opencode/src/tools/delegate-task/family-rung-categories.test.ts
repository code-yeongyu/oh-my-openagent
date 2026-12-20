import { afterEach, describe, expect, spyOn, test } from "bun:test"

import * as connectedProvidersCache from "../../shared/connected-providers-cache"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { resolveCategoryConfig } from "./categories"
import { resolveCategoryExecution } from "./category-resolver"
import type { ExecutorContext } from "./executor-types"
import type { DelegateTaskArgs } from "./types"

// #16240: a builtin category default, gate or rung naming the latest member of a family follows the newest
// GA member its listed provider serves; a user-chosen category model stays as the user wrote it.

const cacheSpies: Array<{ mockRestore: () => void }> = []

afterEach(() => {
  for (const cacheSpy of cacheSpies.splice(0)) cacheSpy.mockRestore()
})

function stubProviderCache(models: Record<string, string[]>): void {
  cacheSpies.push(
    spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      models,
      connected: Object.keys(models),
      updatedAt: "2026-12-05T00:00:00.000Z",
    }),
  )
  cacheSpies.push(spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(Object.keys(models)))
}

function executorContext(userCategories: ExecutorContext["userCategories"] = undefined): ExecutorContext {
  return {
    client: unsafeTestValue({}),
    manager: unsafeTestValue({}),
    directory: "/tmp/family-rung-categories",
    userCategories,
    sisyphusJuniorModel: undefined,
  }
}

function args(category: string): DelegateTaskArgs {
  return { category, prompt: "Do the work.", description: "family rungs", run_in_background: false, load_skills: [] }
}

describe("builtin categories follow the newest family member (#16240)", () => {
  test("#given the shipped Opus and a newer GA Opus #when unspecified-high is spawned #then it runs the newer Opus", async () => {
    stubProviderCache({ anthropic: ["claude-opus-5-5", "claude-opus-5-6"] })

    const result = await resolveCategoryExecution(args("unspecified-high"), executorContext(), undefined, undefined)

    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("anthropic/claude-opus-5-6")
  })

  test("#given only a newer GA Astra #when ultrabrain config resolves #then the gate opens", () => {
    expect(resolveCategoryConfig("ultrabrain", { availableModels: new Set(["openai/gpt-6.3-astra"]) })).not.toBeNull()
  })

  test("#given the shipped and a newer GA Astra #when ultrabrain is spawned #then it runs the newer Astra", async () => {
    stubProviderCache({ openai: ["gpt-6.2-astra", "gpt-6.3-astra"] })

    const result = await resolveCategoryExecution(args("ultrabrain"), executorContext(), undefined, undefined)

    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("openai/gpt-6.3-astra")
  })

  test("#given a user category model naming the shipped Opus #when a newer Opus is listed #then the user's model stays", async () => {
    stubProviderCache({ anthropic: ["claude-opus-5-5", "claude-opus-5-6"] })

    const result = await resolveCategoryExecution(
      args("unspecified-high"),
      executorContext({ "unspecified-high": { model: "anthropic/claude-opus-5-5" } }),
      undefined,
      undefined,
    )

    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("anthropic/claude-opus-5-5")
  })
})
