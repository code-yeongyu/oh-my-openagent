import { describe, expect, test } from "bun:test"
import type { AgentConfig } from "@opencode-ai/sdk"
import type { CategoryConfig } from "../../config/schema"
import { applyCategoryOverride, applyOverrides, mergeAgentConfig } from "./agent-overrides"
import type { AgentOverrideConfig } from "../types"

function makeBase(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    instructions: "test prompt",
    model: "openai/gpt-5.6-sol",
    mode: "primary",
    ...overrides,
  } as AgentConfig
}

describe("applyCategoryOverride", () => {
  describe("#given canonical reasoning on category", () => {
    test("lowers category reasoning to variant on the agent config", () => {
      // given
      const base = makeBase()
      const categories: Record<string, CategoryConfig> = {
        quick: { reasoning: "xhigh" },
      }

      // when
      const result = applyCategoryOverride(base, "quick", categories)

      // then
      expect(result.variant).toBe("xhigh")
    })

    test("reasoning takes precedence over deprecated variant", () => {
      // given
      const base = makeBase()
      const categories: Record<string, CategoryConfig> = {
        quick: { reasoning: "high", variant: "medium" },
      }

      // when
      const result = applyCategoryOverride(base, "quick", categories)

      // then
      expect(result.variant).toBe("high")
    })

    test("deprecated variant still applied when reasoning is absent", () => {
      // given
      const base = makeBase()
      const categories: Record<string, CategoryConfig> = {
        quick: { variant: "medium" },
      }

      // when
      const result = applyCategoryOverride(base, "quick", categories)

      // then
      expect(result.variant).toBe("medium")
    })
  })
})

describe("mergeAgentConfig", () => {
  describe("#given canonical reasoning on agent override", () => {
    test("lowers reasoning to variant on the merged config", () => {
      // given
      const base = makeBase()
      const override: AgentOverrideConfig = { reasoning: "high" }

      // when
      const result = mergeAgentConfig(base, override)

      // then
      expect(result.variant).toBe("high")
    })

    test("reasoning takes precedence over deprecated variant in override", () => {
      // given
      const base = makeBase()
      const override: AgentOverrideConfig = { reasoning: "high", variant: "medium" }

      // when
      const result = mergeAgentConfig(base, override)

      // then
      expect(result.variant).toBe("high")
    })

    test("deprecated variant still applied when reasoning is absent", () => {
      // given
      const base = makeBase()
      const override: AgentOverrideConfig = { variant: "medium" }

      // when
      const result = mergeAgentConfig(base, override)

      // then
      expect(result.variant).toBe("medium")
    })

    test("reasoning overrides base variant from factory defaults", () => {
      // given
      const base = makeBase({ variant: "low" })
      const override: AgentOverrideConfig = { reasoning: "high" }

      // when
      const result = mergeAgentConfig(base, override)

      // then
      expect(result.variant).toBe("high")
    })

    test("does not set variant when neither reasoning nor variant is in override", () => {
      // given
      const base = makeBase({ variant: "low" })
      const override: AgentOverrideConfig = { temperature: 0.5 }

      // when
      const result = mergeAgentConfig(base, override)

      // then
      expect(result.variant).toBe("low")
    })
  })
})

describe("applyOverrides", () => {
  describe("#given both category and agent reasoning", () => {
    test("agent reasoning takes precedence over category reasoning", () => {
      // given
      const base = makeBase()
      const categories: Record<string, CategoryConfig> = {
        quick: { reasoning: "medium" },
      }
      const override: AgentOverrideConfig = {
        category: "quick",
        reasoning: "high",
      }

      // when
      const result = applyOverrides(base, override, categories)

      // then
      expect(result.variant).toBe("high")
    })

    test("agent reasoning takes precedence over category variant", () => {
      // given
      const base = makeBase()
      const categories: Record<string, CategoryConfig> = {
        quick: { variant: "medium" },
      }
      const override: AgentOverrideConfig = {
        category: "quick",
        reasoning: "high",
      }

      // when
      const result = applyOverrides(base, override, categories)

      // then
      expect(result.variant).toBe("high")
    })

    test("category reasoning applied when agent has no reasoning or variant", () => {
      // given
      const base = makeBase()
      const categories: Record<string, CategoryConfig> = {
        quick: { reasoning: "high" },
      }
      const override: AgentOverrideConfig = {
        category: "quick",
        temperature: 0.3,
      }

      // when
      const result = applyOverrides(base, override, categories)

      // then
      expect(result.variant).toBe("high")
    })
  })
})
