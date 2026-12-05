import { describe, expect, test } from "bun:test"

import { getModelCapabilities, type ModelCapabilitiesSnapshot } from "./model-capabilities"

const snapshot: ModelCapabilitiesSnapshot = {
  generatedAt: "2026-12-01T00:00:00.000Z",
  sourceUrl: "https://models.dev/api.json",
  models: {
    "claude-opus-4-7": {
      id: "claude-opus-4-7",
      family: "claude-opus",
      reasoning: true,
      limit: { context: 1_000_000, output: 128_000 },
    },
  },
}

describe("getModelCapabilities registry source (#16248)", () => {
  test("#given a registry model the snapshot does not know #when resolving #then context, output and reasoning come from the registry", () => {
    const capabilities = getModelCapabilities({
      providerID: "acme",
      modelID: "nova-9",
      bundledSnapshot: snapshot,
      registryModel: {
        contextWindow: 400_000,
        maxOutputTokens: 64_000,
        reasoning: true,
        thinkingLevels: ["low", "medium", "high", "xhigh"],
      },
    })

    expect(capabilities.contextWindow).toBe(400_000)
    expect(capabilities.maxOutputTokens).toBe(64_000)
    expect(capabilities.reasoning).toBe(true)
    expect(capabilities.supportsThinking).toBe(true)
    expect(capabilities.variants).toEqual(["low", "medium", "high", "xhigh"])
    expect(capabilities.diagnostics).toMatchObject({
      resolutionMode: "registry-backed",
      contextWindow: { source: "registry" },
      maxOutputTokens: { source: "registry" },
      reasoning: { source: "registry" },
      supportsThinking: { source: "registry" },
      variants: { source: "registry" },
    })
  })

  test("#given registry facts that disagree with the snapshot #when resolving #then the registry wins", () => {
    const capabilities = getModelCapabilities({
      providerID: "anthropic",
      modelID: "claude-opus-4-7",
      bundledSnapshot: snapshot,
      registryModel: { contextWindow: 200_000, maxOutputTokens: 32_000, reasoning: false, thinkingLevels: [] },
    })

    expect(capabilities.contextWindow).toBe(200_000)
    expect(capabilities.maxOutputTokens).toBe(32_000)
    expect(capabilities.reasoning).toBe(false)
    expect(capabilities.supportsThinking).toBe(false)
  })

  test("#given no registry model #when resolving a snapshot model #then the snapshot stays the source", () => {
    const capabilities = getModelCapabilities({
      providerID: "anthropic",
      modelID: "claude-opus-4-7",
      bundledSnapshot: snapshot,
    })

    expect(capabilities.contextWindow).toBe(1_000_000)
    expect(capabilities.maxOutputTokens).toBe(128_000)
    expect(capabilities.reasoning).toBe(true)
    expect(capabilities.diagnostics).toMatchObject({
      resolutionMode: "snapshot-backed",
      contextWindow: { source: "bundled-snapshot" },
      maxOutputTokens: { source: "bundled-snapshot" },
    })
  })
})
