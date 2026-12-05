import { describe, expect, test } from "bun:test"

import { getModelCapabilities, type ModelCapabilitiesSnapshot } from "./model-capabilities"

// On the senpi path the engine's own registry model is the first capability source; the bundled
// models.dev snapshot only fills what the registry leaves out. Without a registry model (the OpenCode
// path) the snapshot stays primary.

const bundledSnapshot: ModelCapabilitiesSnapshot = {
  generatedAt: "2026-12-01T00:00:00.000Z",
  sourceUrl: "https://models.dev/api.json",
  models: {
    "claude-opus-5-5": {
      id: "claude-opus-5-5",
      family: "claude-opus",
      reasoning: true,
      limit: { context: 1_000_000, output: 128_000 },
    },
  },
}

describe("registry model as the first capability source", () => {
  test("#given a registry model the snapshot does not know #when capabilities resolve #then context, output and reasoning come from the registry", () => {
    const result = getModelCapabilities({
      providerID: "acme",
      modelID: "acme-novel-9",
      bundledSnapshot,
      registryModel: {
        contextWindow: 400_000,
        maxOutputTokens: 64_000,
        reasoning: true,
        thinkingLevels: ["off", "low", "medium", "high"],
      },
    })

    expect(result.contextWindow).toBe(400_000)
    expect(result.maxOutputTokens).toBe(64_000)
    expect(result.reasoning).toBe(true)
    expect(result.supportsThinking).toBe(true)
    expect(result.reasoningEfforts).toEqual(["none", "low", "medium", "high"])
    expect(result.diagnostics.contextWindow.source).toBe("registry")
    expect(result.diagnostics.reasoningEfforts.source).toBe("registry")
    expect(result.diagnostics.resolutionMode).toBe("registry-backed")
  })

  test("#given a registry model the snapshot also knows #when the two disagree #then the registry wins", () => {
    const result = getModelCapabilities({
      providerID: "anthropic",
      modelID: "claude-opus-5-5",
      bundledSnapshot,
      registryModel: { contextWindow: 200_000, maxOutputTokens: 32_000, reasoning: false },
    })

    expect(result.contextWindow).toBe(200_000)
    expect(result.maxOutputTokens).toBe(32_000)
    expect(result.reasoning).toBe(false)
    expect(result.supportsThinking).toBe(false)
    expect(result.diagnostics.maxOutputTokens.source).toBe("registry")
  })

  test("#given a registry model without a context window #when the snapshot has one #then the snapshot fills it", () => {
    const result = getModelCapabilities({
      providerID: "anthropic",
      modelID: "claude-opus-5-5",
      bundledSnapshot,
      registryModel: { reasoning: true },
    })

    expect(result.contextWindow).toBe(1_000_000)
    expect(result.diagnostics.contextWindow.source).toBe("bundled-snapshot")
  })

  test("#given no registry model #when capabilities resolve #then the snapshot stays primary", () => {
    const result = getModelCapabilities({ providerID: "anthropic", modelID: "claude-opus-5-5", bundledSnapshot })

    expect(result.contextWindow).toBe(1_000_000)
    expect(result.maxOutputTokens).toBe(128_000)
    expect(result.diagnostics.resolutionMode).toBe("snapshot-backed")
  })
})
