import { describe, expect, test } from "bun:test"

import { senpiModelCapabilities } from "./registry-model-capabilities"

// The senpi registry port: a registry entry's own fields are the first capability source.

describe("senpiModelCapabilities", () => {
  test("#given a registry model the snapshot does not know #when its capabilities resolve #then they come from the registry entry", () => {
    const model = { provider: "acme", id: "acme-novel-9", contextWindow: 400_000, maxTokens: 64_000, reasoning: true }

    const capabilities = senpiModelCapabilities(model, () => ["off", "low", "high"])

    expect(capabilities).toMatchObject({
      contextWindow: 400_000,
      maxOutputTokens: 64_000,
      reasoning: true,
      supportsThinking: true,
      reasoningEfforts: ["none", "low", "high"],
    })
    expect(capabilities?.diagnostics.resolutionMode).toBe("registry-backed")
  })

  test("#given a value without a provider and id #when its capabilities resolve #then there are none", () => {
    expect(senpiModelCapabilities({ contextWindow: 400_000, maxTokens: 64_000 })).toBeUndefined()
  })
})
