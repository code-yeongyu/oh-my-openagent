/// <reference types="bun-types" />

import { describe, expect, it } from "bun:test"

import { resolveCategory } from "./index"
import { isGemini4FamilyModel, isGemini4HydrogenModel } from "./gemini-models"
import {
  DEEP_HIGH_CATEGORY_PROMPT_APPEND,
  DEEP_HIGH_CATEGORY_PROMPT_APPEND_GEMINI_4,
  DEEP_HIGH_CATEGORY_PROMPT_APPEND_GPT,
  DEEP_LOW_CATEGORY_PROMPT_APPEND,
  DEEP_LOW_CATEGORY_PROMPT_APPEND_GEMINI_4,
  DEEP_LOW_CATEGORY_PROMPT_APPEND_GPT,
  QUICK_CATEGORY_PROMPT_APPEND_GEMINI_4,
  ULTRABRAIN_CATEGORY_PROMPT_APPEND_GEMINI_4,
  UNSPECIFIED_HIGH_CATEGORY_PROMPT_APPEND_GEMINI_4,
  UNSPECIFIED_LOW_CATEGORY_PROMPT_APPEND_GEMINI_4,
  resolveDeepHighCategoryPromptAppend,
  resolveDeepLowCategoryPromptAppend,
  resolveQuickCategoryPromptAppend,
  resolveUltrabrainCategoryPromptAppend,
  resolveUnspecifiedHighCategoryPromptAppend,
  resolveUnspecifiedLowCategoryPromptAppend,
} from "./openai-categories"
import {
  VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4,
  resolveVisualCategoryPromptAppend,
} from "./google-categories"
import {
  ARCHITECT_CATEGORY_PROMPT_APPEND_GEMINI_4,
  resolveArchitectCategoryPromptAppend,
} from "./anthropic-categories"
import {
  WRITING_CATEGORY_PROMPT_APPEND_GEMINI_4,
  resolveWritingCategoryPromptAppend,
} from "./kimi-categories"

const GEMINI_4_IDS = [
  "antigravity-acp-cli/gemini-4-neon-medium",
  "antigravity-acp-cli/gemini-4-carbon-high",
  "google/gemini-4-neon",
  "google/gemini-4-hydrogen",
  "antigravity-acp-cli/gemini-pro-orchestrator",
  "Orchestrator (Neon)",
  "Orchestrator (Carbon)",
] as const

const NON_GEMINI_IDS = [
  "openai/gpt-6.2-sol",
  "anthropic/claude-opus-5-5",
  "zai-coding-plan/glm-5.3",
  "kimi-coding/k3.1-pro",
  "deepseek/deepseek-flash",
  undefined,
] as const

describe("Gemini 4 family category adaptations", () => {
  it("matches Gemini 4 ids without false-matching non-Gemini vendors", () => {
    for (const id of GEMINI_4_IDS) expect(isGemini4FamilyModel(id), id).toBe(true)
    expect(isGemini4HydrogenModel("google/gemini-4-hydrogen")).toBe(true)
    expect(isGemini4HydrogenModel("antigravity-acp-cli/gemini-4-neon-medium")).toBe(false)
    for (const id of NON_GEMINI_IDS) expect(isGemini4FamilyModel(id), String(id)).toBe(false)
  })

  it("routes every supported category resolver to calm Gemini 4 variants while preserving non-Gemini defaults", () => {
    for (const id of GEMINI_4_IDS) {
      expect(resolveUltrabrainCategoryPromptAppend(id)).toBe(ULTRABRAIN_CATEGORY_PROMPT_APPEND_GEMINI_4)
      expect(resolveDeepLowCategoryPromptAppend(id)).toBe(DEEP_LOW_CATEGORY_PROMPT_APPEND_GEMINI_4)
      expect(resolveDeepHighCategoryPromptAppend(id)).toBe(DEEP_HIGH_CATEGORY_PROMPT_APPEND_GEMINI_4)
      expect(resolveUnspecifiedHighCategoryPromptAppend(id)).toBe(UNSPECIFIED_HIGH_CATEGORY_PROMPT_APPEND_GEMINI_4)
      expect(resolveQuickCategoryPromptAppend(id)).toBe(QUICK_CATEGORY_PROMPT_APPEND_GEMINI_4)
      expect(resolveVisualCategoryPromptAppend(id)).toBe(VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4)
      expect(resolveArchitectCategoryPromptAppend(id)).toBe(ARCHITECT_CATEGORY_PROMPT_APPEND_GEMINI_4)
      expect(resolveWritingCategoryPromptAppend(id)).toBe(WRITING_CATEGORY_PROMPT_APPEND_GEMINI_4)
    }

    expect(resolveUnspecifiedLowCategoryPromptAppend("google/gemini-4-carbon")).toBe(
      UNSPECIFIED_LOW_CATEGORY_PROMPT_APPEND_GEMINI_4,
    )
    expect(resolveUnspecifiedLowCategoryPromptAppend("google/gemini-4-hydrogen")).toBe(
      QUICK_CATEGORY_PROMPT_APPEND_GEMINI_4,
    )

    for (const id of NON_GEMINI_IDS) {
      expect(resolveDeepLowCategoryPromptAppend(id)).toBe(
        id?.includes("gpt-6") ? DEEP_LOW_CATEGORY_PROMPT_APPEND_GPT : DEEP_LOW_CATEGORY_PROMPT_APPEND,
      )
      expect(resolveDeepHighCategoryPromptAppend(id)).toBe(
        id?.includes("gpt-6") ? DEEP_HIGH_CATEGORY_PROMPT_APPEND_GPT : DEEP_HIGH_CATEGORY_PROMPT_APPEND,
      )
      expect(resolveVisualCategoryPromptAppend(id)).toContain("DESIGN_SYSTEM_WORKFLOW_MANDATE")
      expect(resolveWritingCategoryPromptAppend(id)).toContain("ANTI-AI-SLOP RULES")
    }
  })

  it("removes ALL-CAPS threat shouting from visual-engineering Gemini 4 prompt while retaining 4-phase workflow", () => {
    expect(VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4).not.toContain("INCONSISTENT GARBAGE")
    expect(VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4).not.toContain("VIOLATION = BROKEN OUTPUT")
    expect(VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4).toContain("5-10 representative components")
    expect(VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4).toContain("desktop and mobile widths")
  })

  it("applies resolved Gemini 4 prompt_append when resolving quick and visual-engineering via resolveCategory", () => {
    const models = [
      { provider: "antigravity-acp-cli", id: "gemini-4-neon-medium" },
      { provider: "antigravity-acp-cli", id: "gemini-4-hydrogen" },
      { provider: "anthropic", id: "claude-opus-5-5" },
    ]
    const registry = {
      getAvailable: () => models,
      find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    }

    const neonQuick = resolveCategory(
      "quick",
      { categories: { quick: { model: "antigravity-acp-cli/gemini-4-neon-medium" } } },
      registry,
    )
    expect(neonQuick.kind).toBe("resolved")
    if (neonQuick.kind === "resolved") {
      expect(neonQuick.spec.prompt_append).toBe(QUICK_CATEGORY_PROMPT_APPEND_GEMINI_4)
    }

    const claudeVisual = resolveCategory(
      "visual-engineering",
      { categories: { "visual-engineering": { model: "anthropic/claude-opus-5-5" } } },
      registry,
    )
    expect(claudeVisual.kind).toBe("resolved")
    if (claudeVisual.kind === "resolved") {
      expect(claudeVisual.spec.prompt_append).toContain("INCONSISTENT GARBAGE")
    }
  })
})
