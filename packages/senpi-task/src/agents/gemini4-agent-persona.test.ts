/// <reference types="bun-types" />

import { describe, expect, it } from "bun:test"

import { BUILTIN_AGENTS } from "./builtin"
import { mapOmoConfigAgents } from "./omo-config-agents"
import { resolveAgent } from "./resolve-agent"
import { resolveTaskAgents } from "./task-agents"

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

  it("delivers prompt_append through resolveTaskAgents exactly once and handles prompt_append-only custom agents", () => {
    const agents = resolveTaskAgents({
      agents: {
        explore: { prompt_append: "CANARY_APPEND_ONCE" },
        "append-only-custom": { prompt_append: "ONLY_APPEND" },
      },
    })

    const onGemini = resolveAgent(
      "explore",
      agents,
      registry([{ provider: "antigravity-acp", id: "gemini-4-neon-high" }]),
      { modelOverride: "antigravity-acp/gemini-4-neon-high" },
    )
    expect(onGemini.kind).toBe("resolved")
    if (onGemini.kind === "resolved") {
      expect(onGemini.instructions).toContain(BUILTIN_AGENTS.explore.prompt ?? "")
      expect(onGemini.instructions?.split("CANARY_APPEND_ONCE").length).toBe(2)
      expect(onGemini.instructions).toContain('<Gemini_Agent_Execution_Contract agent="explore">')
    }

    const onClaude = resolveAgent(
      "explore",
      agents,
      registry([{ provider: "anthropic", id: "claude-opus-5-5" }]),
      { modelOverride: "anthropic/claude-opus-5-5" },
    )
    expect(onClaude.kind).toBe("resolved")
    if (onClaude.kind === "resolved") {
      expect(onClaude.instructions).toContain(BUILTIN_AGENTS.explore.prompt ?? "")
      expect(onClaude.instructions?.split("CANARY_APPEND_ONCE").length).toBe(2)
      expect(onClaude.instructions).not.toContain("Gemini_Agent_Execution_Contract")
    }

    const appendOnly = resolveAgent(
      "append-only-custom",
      agents,
      registry([{ provider: "antigravity-acp", id: "gemini-4-neon-high" }]),
      { modelOverride: "antigravity-acp/gemini-4-neon-high" },
    )
    expect(appendOnly.kind).toBe("resolved")
    if (appendOnly.kind === "resolved") {
      expect(appendOnly.instructions).toBe("ONLY_APPEND")
    }
  })

  it("attaches execution contracts strictly according to the final resolved model across overrides and fallback chains", () => {
    const configuredGemini = {
      ...BUILTIN_AGENTS,
      explore: { ...BUILTIN_AGENTS.explore, model: "antigravity-acp/gemini-4-neon-high" },
    }
    const overriddenToClaude = resolveAgent(
      "explore",
      configuredGemini,
      registry([{ provider: "anthropic", id: "claude-opus-5-5" }]),
      { modelOverride: "anthropic/claude-opus-5-5" },
    )
    expect(overriddenToClaude.kind).toBe("resolved")
    if (overriddenToClaude.kind === "resolved") {
      expect(overriddenToClaude.instructions).toBe(BUILTIN_AGENTS.explore.prompt)
      expect(overriddenToClaude.instructions).not.toContain("Gemini_Agent_Execution_Contract")
    }

    const configuredClaude = {
      ...BUILTIN_AGENTS,
      explore: { ...BUILTIN_AGENTS.explore, model: "anthropic/claude-opus-5-5" },
    }
    const overriddenToGemini = resolveAgent(
      "explore",
      configuredClaude,
      registry([{ provider: "antigravity-acp", id: "gemini-4-neon-high" }]),
      { modelOverride: "antigravity-acp/gemini-4-neon-high" },
    )
    expect(overriddenToGemini.kind).toBe("resolved")
    if (overriddenToGemini.kind === "resolved") {
      expect(overriddenToGemini.instructions).toContain('<Gemini_Agent_Execution_Contract agent="explore">')
    }

    const fallbackToGemini = {
      ...BUILTIN_AGENTS,
      explore: {
        ...BUILTIN_AGENTS.explore,
        models: ["anthropic/claude-opus-5-5", "antigravity-acp/gemini-4-carbon-high"],
      },
    }
    const resolvedFallbackGemini = resolveAgent(
      "explore",
      fallbackToGemini,
      registry([{ provider: "antigravity-acp", id: "gemini-4-carbon-high" }]),
    )
    expect(resolvedFallbackGemini.kind).toBe("resolved")
    if (resolvedFallbackGemini.kind === "resolved") {
      expect(resolvedFallbackGemini.model).toBe("antigravity-acp/gemini-4-carbon-high")
      expect(resolvedFallbackGemini.instructions).toContain('<Gemini_Agent_Execution_Contract agent="explore">')
    }

    const fallbackToClaude = {
      ...BUILTIN_AGENTS,
      explore: {
        ...BUILTIN_AGENTS.explore,
        models: ["antigravity-acp/gemini-4-carbon-high", "anthropic/claude-opus-5-5"],
      },
    }
    const resolvedFallbackClaude = resolveAgent(
      "explore",
      fallbackToClaude,
      registry([{ provider: "anthropic", id: "claude-opus-5-5" }]),
    )
    expect(resolvedFallbackClaude.kind).toBe("resolved")
    if (resolvedFallbackClaude.kind === "resolved") {
      expect(resolvedFallbackClaude.model).toBe("anthropic/claude-opus-5-5")
      expect(resolvedFallbackClaude.instructions).toBe(BUILTIN_AGENTS.explore.prompt)
      expect(resolvedFallbackClaude.instructions).not.toContain("Gemini_Agent_Execution_Contract")
    }

    const onGemini3 = resolveAgent(
      "explore",
      BUILTIN_AGENTS,
      registry([{ provider: "google", id: "gemini-3.1-pro" }]),
      { modelOverride: "google/gemini-3.1-pro" },
    )
    expect(onGemini3.kind).toBe("resolved")
    if (onGemini3.kind === "resolved") {
      expect(onGemini3.instructions).toBe(BUILTIN_AGENTS.explore.prompt)
      expect(onGemini3.instructions).not.toContain("Gemini_Agent_Execution_Contract")
    }
  })
})
