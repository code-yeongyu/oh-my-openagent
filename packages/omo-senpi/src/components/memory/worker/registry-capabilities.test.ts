import { describe, expect, test } from "bun:test"

import { registryModelCapabilities } from "./registry-capabilities"

describe("registryModelCapabilities (#16248)", () => {
  test("#given a registry model the snapshot does not know #when resolved #then context, output and thinking levels come from the registry", () => {
    const capabilities = registryModelCapabilities("acme", "nova-9", {
      provider: "acme",
      id: "nova-9",
      contextWindow: 400_000,
      maxTokens: 64_000,
      reasoning: true,
      thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
    })

    expect(capabilities.contextWindow).toBe(400_000)
    expect(capabilities.maxOutputTokens).toBe(64_000)
    expect(capabilities.reasoning).toBe(true)
    expect(capabilities.variants).toEqual(["low", "medium", "high", "xhigh"])
    expect(capabilities.diagnostics.contextWindow.source).toBe("registry")
  })

  test("#given a map-less reasoning model whose id senpi infers xhigh for #when resolved #then xhigh is offered (#16256)", () => {
    const capabilities = registryModelCapabilities("vercel-ai-gateway", "deepseek/deepseek-v4-pro", {
      provider: "vercel-ai-gateway",
      id: "deepseek/deepseek-v4-pro",
      api: "anthropic-messages",
      reasoning: true,
    })

    expect(capabilities.variants).toEqual(["minimal", "low", "medium", "high", "xhigh"])
  })

  test("#given a registry model without reasoning #when its heuristic family has levels #then the registry still offers none", () => {
    const capabilities = registryModelCapabilities("amazon-bedrock", "meta.llama3-3-70b-instruct-v1:0", {
      contextWindow: 128_000,
      reasoning: false,
    })

    expect(capabilities.supportsThinking).toBe(false)
    expect(capabilities.variants).toBeUndefined()
  })

  test("#given an entry with no context window #when the bundled snapshot knows the model #then the snapshot fills it", () => {
    const capabilities = registryModelCapabilities("kimi", "kimi-k3.1-pro", { provider: "kimi", id: "kimi-k3.1-pro" })

    expect(capabilities.contextWindow).toBe(1_048_576)
    expect(capabilities.diagnostics.contextWindow.source).toBe("bundled-snapshot")
  })

  test("#given a registry window that disagrees with the bundled snapshot #when resolved #then the registry wins", () => {
    const capabilities = registryModelCapabilities("kimi", "kimi-k3.1-pro", { contextWindow: 256_000 })

    expect(capabilities.contextWindow).toBe(256_000)
  })
})
