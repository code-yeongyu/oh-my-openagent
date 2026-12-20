import { afterEach, describe, expect, spyOn, test } from "bun:test"

import * as connectedProvidersCache from "../../shared/connected-providers-cache"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { resolveCategoryConfig } from "./categories"
import { resolveCategoryExecution } from "./category-resolver"
import type { ExecutorContext } from "./executor-types"

const SYSTEM_DEFAULT_MODEL = "openai/gpt-6-sol"

const cacheSpies: Array<{ mockRestore: () => void }> = []

afterEach(() => {
  for (const cacheSpy of cacheSpies.splice(0)) cacheSpy.mockRestore()
})

function stubProviderCache(models: Record<string, string[]>): void {
  cacheSpies.push(
    spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      models,
      connected: Object.keys(models),
      updatedAt: "2026-09-23T00:00:00.000Z",
    }),
  )
  cacheSpies.push(spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(Object.keys(models)))
}

function executorContext(userCategories: ExecutorContext["userCategories"] = undefined): ExecutorContext {
  return {
    client: unsafeTestValue({}),
    manager: unsafeTestValue({}),
    directory: "/tmp/builtin-category-availability",
    userCategories,
    sisyphusJuniorModel: undefined,
  }
}

describe("builtin category availability", () => {
  test("deep stays closed when the system default is the only available model", () => {
    expect(
      resolveCategoryConfig("deep", {
        systemDefaultModel: SYSTEM_DEFAULT_MODEL,
        availableModels: new Set([SYSTEM_DEFAULT_MODEL]),
      }),
    ).toBeNull()
  })

  test("deep reports its missing gate model instead of running on the system default", async () => {
    stubProviderCache({ openai: ["gpt-6-sol", "gpt-5.6-sol", "gpt-6-astra"] })

    const result = await resolveCategoryExecution(
      { category: "deep" },
      executorContext(),
      undefined,
      SYSTEM_DEFAULT_MODEL,
    )

    expect(result.actualModel).toBeUndefined()
    expect(result.error).toContain('Category "deep" requires model "gpt-6.3-astra"')
    expect(result.error).not.toContain(SYSTEM_DEFAULT_MODEL)
  })

  test("unspecified-high runs on its second rung when Opus is missing", async () => {
    stubProviderCache({ "zai-coding-plan": ["glm-5.3"], openai: ["gpt-6-sol"] })

    const result = await resolveCategoryExecution(
      { category: "unspecified-high" },
      executorContext(),
      undefined,
      SYSTEM_DEFAULT_MODEL,
    )

    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("zai-coding-plan/glm-5.3")
  })

  test("unspecified-high selects Copilot's dotted Opus 5.5 id", async () => {
    stubProviderCache({ "github-copilot": ["claude-opus-5.5"] })

    const result = await resolveCategoryExecution(
      { category: "unspecified-high" },
      executorContext(),
      undefined,
      SYSTEM_DEFAULT_MODEL,
    )
    expect(result.actualModel).toBe("github-copilot/claude-opus-5.5")
  })

  test("an explicit deep model opens the lane without Astra", async () => {
    stubProviderCache({ openai: ["gpt-6-sol", "gpt-5.6-sol"] })

    const result = await resolveCategoryExecution(
      { category: "deep" },
      executorContext({ deep: { model: "openai/gpt-5.6-sol" } }),
      undefined,
      SYSTEM_DEFAULT_MODEL,
    )

    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("openai/gpt-5.6-sol")
  })
})

describe("retired category requests", () => {
  for (const [category, model] of [
    ["artistry", "anthropic/claude-fable-5-2"],
    ["writing", "anthropic/claude-sonnet-5-5"],
    ["git", "openai/gpt-6-luna-fast"],
    ["ultrabrain", "anthropic/claude-opus-5-5"],
  ] as const) {
    test(`${category} delegates through its replacement without becoming a builtin`, async () => {
      stubProviderCache({
        anthropic: ["claude-fable-5-2", "claude-sonnet-5-5", "claude-opus-5-5"],
        openai: ["gpt-6-luna-fast", "gpt-6.3-astra"],
      })

      expect(resolveCategoryConfig(category, {})).toBeNull()
      const result = await resolveCategoryExecution({ category }, executorContext(), undefined, SYSTEM_DEFAULT_MODEL)
      expect(result.actualModel).toBe(model)
    })
  }

  test("a user category takes precedence over the alias of the same name", async () => {
    stubProviderCache({ openai: ["gpt-5.6-sol", "gpt-6-luna-fast"] })

    const result = await resolveCategoryExecution(
      { category: "git" },
      executorContext({ git: { model: "openai/gpt-5.6-sol" } }),
      undefined,
      SYSTEM_DEFAULT_MODEL,
    )
    expect(result.actualModel).toBe("openai/gpt-5.6-sol")
  })
})
