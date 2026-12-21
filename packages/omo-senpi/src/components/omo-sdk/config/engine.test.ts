import { describe, expect, test } from "bun:test"
import { resolvedChains } from "./engine"

describe("resolved fallback policy", () => {
  test("removes Astra and kiro-kiru from configured chains", () => {
    const resolved = resolvedChains(
      {},
      {
        retry: {
          fallbackChains: {
            "claude-opus-5-5": ["kiro-kiru/claude-opus-5-5", "openai/gpt-6.3-astra", "anthropic/claude-fable-5-2"],
            "openai/gpt-6.2-astra": ["anthropic/claude-opus-5-5"],
          },
        },
      },
    )
    expect(resolved["claude-opus-5-5"]).toEqual(["anthropic/claude-fable-5-2"])
    expect(resolved["openai/gpt-6.2-astra"]).toBeUndefined()
  })
})
