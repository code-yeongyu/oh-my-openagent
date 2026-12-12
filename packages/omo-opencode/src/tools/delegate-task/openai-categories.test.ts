declare const require: (name: string) => any
const { describe, test, expect } = require("bun:test")

import {
  DEEP_CATEGORY_PROMPT_APPEND,
  DEEP_CATEGORY_PROMPT_APPEND_GPT,
  OPENAI_CATEGORIES,
  ULTRABRAIN_CATEGORY_PROMPT_APPEND_GPT_6_ASTRA,
  UNSPECIFIED_HIGH_CATEGORY_PROMPT_APPEND_GPT_6_ASTRA,
  resolveDeepCategoryPromptAppend,
  resolveUltrabrainCategoryPromptAppend,
  resolveUnspecifiedHighCategoryPromptAppend,
} from "./openai-categories"

const ASTRA_IDS = ["gpt-6-astra", "openai/gpt-6-astra", "openai-codex/gpt-6-astra-fast", "github-copilot/gpt-6-astra"]
const GPT_5_IDS = ["openai/gpt-5.5", "openai/gpt-5.5 medium", "openai/gpt-5-5", "openai/gpt-5.6-sol"]
const NON_GPT_IDS = ["openai/gpt-5.4", "anthropic/claude-opus-4-7", undefined]

describe("deep prompt append resolver", () => {
  test("every GPT deep-lane model resolves the GPT append", () => {
    for (const id of [...ASTRA_IDS, ...GPT_5_IDS]) {
      //#then
      expect(resolveDeepCategoryPromptAppend(id)).toBe(DEEP_CATEGORY_PROMPT_APPEND_GPT)
    }
  })

  test("a non-GPT or unknown model resolves the generic append", () => {
    for (const id of NON_GPT_IDS) {
      //#then
      expect(resolveDeepCategoryPromptAppend(id)).toBe(DEEP_CATEGORY_PROMPT_APPEND)
    }
  })
})

describe("OPENAI_CATEGORIES deep", () => {
  test("deep runs the latest Astra at medium, gates on it alone and exposes its resolver", () => {
    //#given
    const deep = OPENAI_CATEGORIES.find((c) => c.name === "deep")
    const highCat = OPENAI_CATEGORIES.find((c) => c.name === "unspecified-high")

    //#then
    expect(deep?.config).toEqual({ model: "openai/gpt-6.2-astra", variant: "medium" })
    expect(deep?.requiresModel).toEqual(["gpt-6.2-astra"])
    expect(deep?.resolvePromptAppend).toBe(resolveDeepCategoryPromptAppend)
    expect(OPENAI_CATEGORIES.some((c) => c.name === "deep-low" || c.name === "deep-high")).toBe(false)
    expect(highCat?.config).toEqual({ model: "anthropic/claude-opus-5-5", variant: "medium" })
    expect(highCat?.resolvePromptAppend).toBe(resolveUnspecifiedHighCategoryPromptAppend)
  })

  test("ultrabrain category exposes the Astra-aware resolvePromptAppend hook", () => {
    //#given
    const ultraCat = OPENAI_CATEGORIES.find((c) => c.name === "ultrabrain")

    //#then
    expect(ultraCat).toBeDefined()
    expect(ultraCat?.resolvePromptAppend).toBe(resolveUltrabrainCategoryPromptAppend)
    expect(ultraCat?.config).toEqual({ model: "openai/gpt-6.2-astra", variant: "max" })
    expect(ultraCat?.requiresModel).toEqual(["gpt-6.2-astra"])
  })

  test("quick category does not expose a resolvePromptAppend hook", () => {
    //#given
    const quickCat = OPENAI_CATEGORIES.find((c) => c.name === "quick")

    //#then
    expect(quickCat).toBeDefined()
    expect(quickCat?.resolvePromptAppend).toBeUndefined()
  })
})

describe("GPT-6 Astra category prompt appends", () => {
  test("ultrabrain resolves the Astra append for GPT-6 ids and the generic one otherwise", () => {
    const generic = OPENAI_CATEGORIES.find((c) => c.name === "ultrabrain")?.promptAppend
    for (const id of ASTRA_IDS)
      expect(resolveUltrabrainCategoryPromptAppend(id)).toBe(ULTRABRAIN_CATEGORY_PROMPT_APPEND_GPT_6_ASTRA)
    for (const id of ["openai/gpt-5.6-sol", "openai/gpt-5.5", "anthropic/claude-opus-5-5", undefined])
      expect(resolveUltrabrainCategoryPromptAppend(id)).toBe(generic)
  })

  test("unspecified-high resolves the Astra append for GPT-6 ids and the generic one otherwise", () => {
    const generic = OPENAI_CATEGORIES.find((c) => c.name === "unspecified-high")?.promptAppend
    for (const id of ASTRA_IDS)
      expect(resolveUnspecifiedHighCategoryPromptAppend(id)).toBe(UNSPECIFIED_HIGH_CATEGORY_PROMPT_APPEND_GPT_6_ASTRA)
    for (const id of ["openai/gpt-5.6-sol", "anthropic/claude-opus-5-5", "zai-coding-plan/glm-5.3", undefined])
      expect(resolveUnspecifiedHighCategoryPromptAppend(id)).toBe(generic)
  })
})
