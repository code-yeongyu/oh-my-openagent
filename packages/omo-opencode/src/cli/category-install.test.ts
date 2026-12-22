import { describe, expect, test } from "bun:test"

import { generateModelConfig } from "./model-fallback"
import type { InstallConfig } from "./types"

function createConfig(overrides: Partial<InstallConfig> = {}): InstallConfig {
  return {
    platform: "opencode",
    hasOpenCode: true,
    hasCodex: false,
    hasNative: false,
    hasNativeDev: false,
    codexAutonomous: false,
    hasClaude: false,
    isMax20: false,
    hasOpenAI: false,
    hasGemini: false,
    hasCopilot: false,
    hasOpencodeZen: false,
    hasZaiCodingPlan: false,
    hasKimiForCoding: false,
    hasOpencodeGo: false,
    hasBailianCodingPlan: false,
    hasMinimaxCnCodingPlan: false,
    hasMinimaxCodingPlan: false,
    hasVercelAiGateway: false,
    ...overrides,
  }
}

describe("installer category defaults", () => {
  test.each([
    [
      "Claude Max",
      { hasClaude: true, isMax20: true },
      "unspecified-high",
      {
        model: "anthropic/claude-opus-5-6",
        variant: "medium",
        fallback_models: [{ model: "anthropic/claude-opus-5-5", variant: "medium" }],
      },
    ],
    ["Kimi", { hasKimiForCoding: true }, "quick", { model: "opencode/gpt-6-luna" }],
    ["OpenAI", { hasOpenAI: true }, "quick", { model: "openai/gpt-6-luna-fast" }],
    ["no provider", {}, "quick", { model: "opencode/gpt-6-luna" }],
  ] as const)("selects a live model without installing retired categories for %s", (_, providers, lane, expected) => {
    const { categories } = generateModelConfig(createConfig(providers))

    expect(categories?.[lane]).toEqual(expected)
    for (const name of ["artistry", "writing", "git", "ultrabrain"]) {
      expect(categories).not.toHaveProperty(name)
    }
  })
})
