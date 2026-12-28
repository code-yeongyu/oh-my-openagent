import { describe, expect, test } from "bun:test"

import {
  transformModelForProvider as transformRuntimeModelForProvider,
  transformModelForProviderDisplay as transformModelForProvider,
} from "@oh-my-opencode/model-core"

describe("transformModelForProvider", () => {
  test("maps kimi-for-coding model ids in both display and runtime transforms", () => {
    const cases: readonly (readonly [model: string, expected: string])[] = [
      ["kimi-k3", "k3"],
      ["kimi-k3-256k", "k3-256k"],
    ]

    for (const [model, expected] of cases) {
      expect(transformModelForProvider("kimi-for-coding", model)).toBe(expected)
      expect(transformRuntimeModelForProvider("kimi-for-coding", model)).toBe(expected)
    }
  })

  test("transforms provider model ids without double-transforming or rewriting antigravity ids (#117)", () => {
    const cases: readonly (readonly [provider: string, model: string, expected: string])[] = [
      // github-copilot
      ["github-copilot", "claude-opus-4-7", "claude-opus-4.7"],
      ["github-copilot", "claude-sonnet-4-5", "claude-sonnet-4.5"],
      ["github-copilot", "claude-haiku-4-5", "claude-haiku-4.5"],
      ["github-copilot", "gemini-3.1-pro", "gemini-3.1-pro-preview"],
      ["github-copilot", "gemini-3-flash", "gemini-3-flash-preview"],
      ["github-copilot", "gemini-3.1-pro-preview", "gemini-3.1-pro-preview"],
      ["github-copilot", "gemini-3-flash-preview", "gemini-3-flash-preview"],
      // google (including #117 antigravity-gemini-3-flash preservation)
      ["google", "gemini-3.1-pro", "gemini-3.1-pro-preview"],
      ["google", "gemini-2.5-flash", "gemini-2.5-flash"],
      ["google", "gemini-3-flash-preview", "gemini-3-flash-preview"],
      ["google", "gemini-3.1-pro-preview", "gemini-3.1-pro-preview"],
      ["google", "claude-opus-4-7", "claude-opus-4-7"],
      ["google", "antigravity-gemini-3-flash", "antigravity-gemini-3-flash"],
      ["google", "google/antigravity-gemini-3-flash", "google/antigravity-gemini-3-flash"],
      ["google", "gemini-3-flash", "gemini-3-flash-preview"],
      ["google", "google/gemini-3-flash", "google/gemini-3-flash-preview"],
      // anthropic: preserve hyphenated form for config output
      ["anthropic", "claude-opus-4-7", "claude-opus-4-7"],
      ["anthropic", "claude-sonnet-4-6", "claude-sonnet-4-6"],
      ["anthropic", "claude-haiku-4-5", "claude-haiku-4-5"],
      // vercel
      ["vercel", "claude-opus-4-7", "anthropic/claude-opus-4.7"],
      ["vercel", "claude-sonnet-4-6", "anthropic/claude-sonnet-4.6"],
      ["vercel", "claude-haiku-4-5", "anthropic/claude-haiku-4.5"],
      ["vercel", "gpt-5.4", "openai/gpt-5.4"],
      ["vercel", "gemini-3.1-pro", "google/gemini-3.1-pro-preview"],
      ["vercel", "gemini-3-flash", "google/gemini-3-flash"],
      ["vercel", "grok-code-fast-1", "xai/grok-code-fast-1"],
      ["vercel", "anthropic/claude-opus-4-7", "anthropic/claude-opus-4.7"],
      ["vercel", "minimax-m2.7", "minimax/minimax-m2.7"],
      ["vercel", "kimi-k2.5", "moonshotai/kimi-k2.5"],
      ["vercel", "glm-5", "zai/glm-5"],
      ["vercel", "big-pickle", "big-pickle"],
      // unknown provider
      ["unknown-provider", "some-model", "some-model"],
      ["unknown-provider", "gemini-3-flash", "gemini-3-flash"],
    ]

    for (const [provider, model, expected] of cases) {
      expect(transformModelForProvider(provider, model)).toBe(expected)
    }
  })

  test("uses separate display and runtime transform implementations", () => {
    const cliResult = transformModelForProvider("anthropic", "claude-opus-4-7")
    const runtimeResult = transformRuntimeModelForProvider("anthropic", "claude-opus-4-7")
    const nonAnthropicScenarios = [
      { provider: "openai", model: "gpt-4o" },
      { provider: "google", model: "gemini-2.5-pro" },
      { provider: "github-copilot", model: "gemini-3-flash" },
      { provider: "vercel", model: "claude-opus-4-7" },
    ] as const

    expect(transformModelForProvider).not.toBe(transformRuntimeModelForProvider)
    expect(cliResult).toBe("claude-opus-4-7")
    expect(runtimeResult).toBe("claude-opus-4-7")

    for (const scenario of nonAnthropicScenarios) {
      expect(transformModelForProvider(scenario.provider, scenario.model)).toBe(
        transformRuntimeModelForProvider(scenario.provider, scenario.model),
      )
    }
  })
})
