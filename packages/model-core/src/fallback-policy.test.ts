import { describe, expect, test } from "bun:test"
import {
  filterAllowedFallbackEntries,
  filterAllowedFallbackModelStrings,
  isForbiddenFallbackReference,
} from "./fallback-policy"

describe("fallback policy", () => {
  test("blocks Astra and kiro-kiru only as fallback references", () => {
    expect(isForbiddenFallbackReference("gpt-6.2-astra")).toBe(true)
    expect(isForbiddenFallbackReference("openai/gpt-6.3-astra")).toBe(true)
    expect(isForbiddenFallbackReference("claude-opus-5-5", ["kiro-kiru"])).toBe(true)
    expect(isForbiddenFallbackReference("claude-opus-5-5", ["anthropic"])).toBe(false)
  })

  test("filters configured fallback strings", () => {
    expect(
      filterAllowedFallbackModelStrings([
        "kiro-kiru/claude-opus-5-5",
        "openai/gpt-6.3-astra",
        "anthropic/claude-opus-5-5",
      ]),
    ).toEqual(["anthropic/claude-opus-5-5"])
  })

  test("filters fallback entries without banning a Claude primary", () => {
    expect(
      filterAllowedFallbackEntries([
        { providers: ["kiro-kiru"], model: "claude-opus-5-5" },
        { providers: ["anthropic"], model: "claude-opus-5-5" },
      ]),
    ).toEqual([{ providers: ["anthropic"], model: "claude-opus-5-5" }])
  })
})
