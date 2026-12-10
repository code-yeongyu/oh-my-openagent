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
  "google/gemini-4-argon",
  "antigravity-acp-cli/gemini-4-hydrogen-xhigh",
  "antigravity-acp-cli/gemini-pro-orchestrator",
  "antigravity-acp-cli/gemini-pro-orchestrator-neon",
  "antigravity-acp-cli/gemini-pro-orchestrator-argon",
  "antigravity-acp-cli/gemini-pro-orchestrator-xhigh",
  "Orchestrator (Neon)",
  "Orchestrator (Carbon)",
  "Orchestrator (Argon)",
  "Orchestrator (Carbon) (Extra)",
] as const

const LEGACY_AND_NEAR_MATCH_IDS = [
  "google/gemini-3.1-pro",
  "google/gemini-3.8-flash",
  "google/gemini-3-flash-preview",
  "google/gemini-4",
  "google/gemini-4-neonx",
  "google/gemini-40-neon",
  "custom/not-gemini-4-neon",
  "antigravity-acp/gemini-pro-orchestrator-unknown",
  "antigravity-acp/gemini-pro-orchestrator-v2",
  "Orchestrator (Flash)",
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
  it("matches Gemini 4 ids and rejects legacy Gemini 3, near-matches, and non-Gemini vendors", () => {
    for (const id of GEMINI_4_IDS) expect(isGemini4FamilyModel(id), id).toBe(true)
    expect(isGemini4HydrogenModel("google/gemini-4-hydrogen")).toBe(true)
    expect(isGemini4HydrogenModel("antigravity-acp-cli/gemini-4-hydrogen-xhigh")).toBe(true)
    expect(isGemini4HydrogenModel("antigravity-acp-cli/gemini-4-neon-medium")).toBe(false)
    for (const id of [...LEGACY_AND_NEAR_MATCH_IDS, ...NON_GEMINI_IDS]) {
      expect(isGemini4FamilyModel(id), String(id)).toBe(false)
      expect(isGemini4HydrogenModel(id), String(id)).toBe(false)
    }
  })

  it("routes every supported category resolver to calm Gemini 4 variants while preserving Gemini 3, near-matches, and non-Gemini defaults", () => {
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

    for (const id of [...LEGACY_AND_NEAR_MATCH_IDS, ...NON_GEMINI_IDS]) {
      if (!id?.includes("gpt-6")) {
        expect(resolveUltrabrainCategoryPromptAppend(id)).toBe(resolveUltrabrainCategoryPromptAppend(undefined))
        expect(resolveDeepLowCategoryPromptAppend(id)).toBe(DEEP_LOW_CATEGORY_PROMPT_APPEND)
        expect(resolveDeepHighCategoryPromptAppend(id)).toBe(DEEP_HIGH_CATEGORY_PROMPT_APPEND)
        expect(resolveUnspecifiedHighCategoryPromptAppend(id)).toBe(
          resolveUnspecifiedHighCategoryPromptAppend(undefined),
        )
      } else {
        expect(resolveDeepLowCategoryPromptAppend(id)).toBe(DEEP_LOW_CATEGORY_PROMPT_APPEND_GPT)
        expect(resolveDeepHighCategoryPromptAppend(id)).toBe(DEEP_HIGH_CATEGORY_PROMPT_APPEND_GPT)
      }
      expect(resolveQuickCategoryPromptAppend(id)).toBe(resolveQuickCategoryPromptAppend(undefined))
      expect(resolveUnspecifiedLowCategoryPromptAppend(id)).toBe(resolveUnspecifiedLowCategoryPromptAppend(undefined))
      expect(resolveVisualCategoryPromptAppend(id)).toBe(resolveVisualCategoryPromptAppend(undefined))
      expect(resolveVisualCategoryPromptAppend(id)).toContain("DESIGN_SYSTEM_WORKFLOW_MANDATE")
      expect(resolveArchitectCategoryPromptAppend(id)).toBe(resolveArchitectCategoryPromptAppend(undefined))
      expect(resolveWritingCategoryPromptAppend(id)).toBe(resolveWritingCategoryPromptAppend(undefined))
      expect(resolveWritingCategoryPromptAppend(id)).toContain("ANTI-AI-SLOP RULES")
    }
  })

  it("removes ALL-CAPS threat shouting from visual-engineering Gemini 4 prompt while retaining 4-phase workflow", () => {
    expect(VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4).not.toContain("INCONSISTENT GARBAGE")
    expect(VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4).not.toContain("VIOLATION = BROKEN OUTPUT")
    expect(VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4).toContain("5-10 representative components")
    expect(VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4).toContain("desktop and mobile widths")
  })

  it("applies resolved Gemini 4 prompt_append across all nine categories via resolveCategory and leaves Gemini 3 / non-Gemini unchanged", () => {
    const models = [
      { provider: "antigravity-acp-cli", id: "gemini-4-neon-medium" },
      { provider: "antigravity-acp-cli", id: "gemini-4-carbon-high" },
      { provider: "antigravity-acp-cli", id: "gemini-4-hydrogen" },
      { provider: "google", id: "gemini-3.1-pro" },
      { provider: "anthropic", id: "claude-opus-5-5" },
    ]
    const registry = {
      getAvailable: () => models,
      find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    }

    const expectedByCategory: readonly [string, string, string][] = [
      ["ultrabrain", "antigravity-acp-cli/gemini-4-neon-medium", ULTRABRAIN_CATEGORY_PROMPT_APPEND_GEMINI_4],
      ["deep-low", "antigravity-acp-cli/gemini-4-neon-medium", DEEP_LOW_CATEGORY_PROMPT_APPEND_GEMINI_4],
      ["deep-high", "antigravity-acp-cli/gemini-4-carbon-high", DEEP_HIGH_CATEGORY_PROMPT_APPEND_GEMINI_4],
      [
        "unspecified-high",
        "antigravity-acp-cli/gemini-4-neon-medium",
        UNSPECIFIED_HIGH_CATEGORY_PROMPT_APPEND_GEMINI_4,
      ],
      ["quick", "antigravity-acp-cli/gemini-4-neon-medium", QUICK_CATEGORY_PROMPT_APPEND_GEMINI_4],
      ["unspecified-low", "antigravity-acp-cli/gemini-4-carbon-high", UNSPECIFIED_LOW_CATEGORY_PROMPT_APPEND_GEMINI_4],
      ["unspecified-low", "antigravity-acp-cli/gemini-4-hydrogen", QUICK_CATEGORY_PROMPT_APPEND_GEMINI_4],
      ["visual-engineering", "antigravity-acp-cli/gemini-4-neon-medium", VISUAL_CATEGORY_PROMPT_APPEND_GEMINI_4],
      ["architect", "antigravity-acp-cli/gemini-4-carbon-high", ARCHITECT_CATEGORY_PROMPT_APPEND_GEMINI_4],
      ["writing", "antigravity-acp-cli/gemini-4-hydrogen", WRITING_CATEGORY_PROMPT_APPEND_GEMINI_4],
    ]

    for (const [category, model, expectedPrompt] of expectedByCategory) {
      const resolved = resolveCategory(category, { categories: { [category]: { model } } }, registry)
      expect(resolved.kind, `${category} -> ${model}`).toBe("resolved")
      if (resolved.kind === "resolved") {
        expect(resolved.spec.prompt_append, `${category} -> ${model}`).toBe(expectedPrompt)
      }
    }

    const gemini3Visual = resolveCategory(
      "visual-engineering",
      { categories: { "visual-engineering": { model: "google/gemini-3.1-pro" } } },
      registry,
    )
    expect(gemini3Visual.kind).toBe("resolved")
    if (gemini3Visual.kind === "resolved") {
      expect(gemini3Visual.spec.prompt_append).toBe(resolveVisualCategoryPromptAppend("google/gemini-3.1-pro"))
      expect(gemini3Visual.spec.prompt_append).toContain("INCONSISTENT GARBAGE")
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
