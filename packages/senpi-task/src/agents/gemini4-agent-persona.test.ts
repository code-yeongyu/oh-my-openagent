/// <reference types="bun-types" />

import { describe, expect, it } from "bun:test"

import { BUILTIN_AGENTS } from "./builtin"
import { mapOmoConfigAgents } from "./omo-config-agents"
import { resolveAgent } from "./resolve-agent"

function registry(models: readonly { provider: string; id: string }[]) {
  return {
    getAvailable: () => models,
    find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
  }
}

describe("Gemini 4 builtin agent guardrails and prompt_append bridging", () => {
  it("maps optional prompt_append from OmoConfig while omitting absent keys", () => {
    const mapped = mapOmoConfigAgents({
      agents: {
        minimal: {},
        oracle: { prompt: "Base prompt.", prompt_append: "Extra rule." },
      },
    })
    expect(mapped.minimal).toEqual({ name: "minimal" })
    expect(mapped.oracle?.prompt_append).toBe("Extra rule.")

    const resolved = resolveAgent(
      "oracle",
      mapped,
      registry([{ provider: "antigravity-acp-cli", id: "gemini-4-neon-high" }]),
      { modelOverride: "antigravity-acp-cli/gemini-4-neon-high" },
    )
    expect(resolved.kind).toBe("resolved")
    if (resolved.kind === "resolved") {
      expect(resolved.instructions).toContain("Base prompt.\n\nExtra rule.")
      expect(resolved.instructions).toContain('<Gemini_Agent_Execution_Contract agent="oracle">')
    }
  })

  it("attaches Gemini_Agent_Execution_Contract on both registry resolution and modelOverride paths", () => {
    const exploreOnNeon = resolveAgent(
      "explore",
      BUILTIN_AGENTS,
      registry([{ provider: "antigravity-acp-cli", id: "gemini-4-carbon-medium" }]),
      { modelOverride: "antigravity-acp-cli/gemini-4-carbon-medium" },
    )
    expect(exploreOnNeon.kind).toBe("resolved")
    if (exploreOnNeon.kind === "resolved") {
      expect(exploreOnNeon.instructions).toContain('<Gemini_Agent_Execution_Contract agent="explore">')
      expect(exploreOnNeon.instructions).toContain("Strict read-only")
    }

    const customAgents = {
      ...BUILTIN_AGENTS,
      explore: { ...BUILTIN_AGENTS.explore, model: "antigravity-acp-cli/gemini-4-neon-high" },
    }
    const exploreDirect = resolveAgent(
      "explore",
      customAgents,
      registry([{ provider: "antigravity-acp-cli", id: "gemini-4-neon-high" }]),
    )
    expect(exploreDirect.kind).toBe("resolved")
    if (exploreDirect.kind === "resolved") {
      expect(exploreDirect.instructions).toContain('<Gemini_Agent_Execution_Contract agent="explore">')
    }
  })

  it("leaves non-Gemini builtin agent instructions untouched", () => {
    const exploreOnClaude = resolveAgent(
      "explore",
      BUILTIN_AGENTS,
      registry([{ provider: "anthropic", id: "claude-opus-5-5" }]),
      { modelOverride: "anthropic/claude-opus-5-5" },
    )
    expect(exploreOnClaude.kind).toBe("resolved")
    if (exploreOnClaude.kind === "resolved") {
      expect(exploreOnClaude.instructions).not.toContain("Gemini_Agent_Execution_Contract")
      expect(exploreOnClaude.instructions).toBe(BUILTIN_AGENTS.explore.prompt)
    }
  })
})
