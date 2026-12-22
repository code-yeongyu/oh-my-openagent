import { describe, expect, test } from "bun:test"
import { CATEGORY_MODEL_REQUIREMENTS } from "./model-requirements"

describe("CATEGORY_MODEL_REQUIREMENTS", () => {
  test("deep requires its single Astra rung (#14155)", () => {
    const requirement = CATEGORY_MODEL_REQUIREMENTS.deep

    expect(requirement.fallbackChain).toEqual([
      { providers: ["openai", "chatgpt-subscription", "opencode"], model: "gpt-6.3-astra", variant: "medium" },
    ])
    expect(requirement.requiresAnyModel).toBe(true)
  })

  test("visual-engineering starts with Fable 5.2 at max", () => {
    expect(CATEGORY_MODEL_REQUIREMENTS["visual-engineering"].fallbackChain.at(0)).toEqual({
      providers: ["anthropic", "anthropic-api", "github-copilot", "opencode"],
      model: "claude-fable-5-2",
      variant: "max",
    })
  })

  test("visual-engineering preserves the order of the six remaining rungs", () => {
    // given
    const requirement = CATEGORY_MODEL_REQUIREMENTS["visual-engineering"]

    // when
    const chain = requirement.fallbackChain

    // then
    expect(chain).toEqual([
      {
        providers: ["anthropic", "anthropic-api", "github-copilot", "opencode"],
        model: "claude-fable-5-2",
        variant: "max",
      },
      {
        providers: ["anthropic", "anthropic-api", "github-copilot", "opencode"],
        model: "claude-fable-5-1",
        variant: "max",
      },
      {
        providers: ["anthropic", "anthropic-api", "github-copilot", "opencode"],
        model: "claude-opus-5-6",
        variant: "max",
      },
      {
        providers: ["anthropic", "anthropic-api", "github-copilot", "opencode"],
        model: "claude-opus-5-5",
        variant: "max",
      },
      {
        providers: ["kimi-for-coding", "moonshotai", "opencode-go"],
        model: "kimi-k3.1-pro",
        variant: "max",
      },
      {
        providers: ["opencode"],
        model: "kimi-k3",
        variant: "max",
      },
    ])
  })

  test("quick follows the approved 9-rung chain with Haiku 5.5 medium after Luna Fast", () => {
    // given
    const requirement = CATEGORY_MODEL_REQUIREMENTS["quick"]

    // when
    const chain = requirement.fallbackChain

    // then
    expect(chain).toEqual([
      {
        providers: ["openai", "chatgpt-subscription"],
        model: "gpt-6-luna-fast",
        variant: "low",
      },
      {
        providers: ["anthropic", "anthropic-api", "github-copilot"],
        model: "claude-haiku-5-5",
        variant: "medium",
      },
      {
        providers: ["deepseek"],
        model: "deepseek-flash",
        variant: "off",
      },
      {
        providers: ["qwen-token-plan", "alibaba-token-plan", "bailian-coding-plan"],
        model: "qwen3.6-flash",
        variant: "low",
      },
      {
        providers: ["opencode-go"],
        model: "minimax-m3",
        variant: "max",
      },
      {
        providers: ["opencode-go"],
        model: "minimax-m2.7",
        variant: "max",
      },
      {
        providers: ["xai"],
        model: "grok-4.20-0309-non-reasoning",
      },
      { providers: ["zai-coding-plan"], model: "glm-5.3-flash", variant: "low" },
      { providers: ["xiaomi"], model: "mimo-v2.6-flash", variant: "low" },
    ])
  })

  test("unspecified-low follows the approved chain headed by claude-sonnet-5-5 medium", () => {
    // given
    const requirement = CATEGORY_MODEL_REQUIREMENTS["unspecified-low"]

    // when
    const chain = requirement.fallbackChain

    // then
    expect(chain).toEqual([
      {
        providers: ["anthropic", "anthropic-api", "github-copilot", "opencode"],
        model: "claude-sonnet-5-5",
        variant: "medium",
      },
      {
        providers: ["xiaomi", "opencode-go"],
        model: "mimo-v2.6-pro",
        variant: "max",
      },
      {
        providers: ["xai", "github-copilot", "opencode-go"],
        model: "grok-4.7",
        variant: "xhigh",
      },
      {
        providers: ["zai-coding-plan", "opencode-go"],
        model: "glm-5.3",
        variant: "high",
      },
      {
        providers: ["openai", "chatgpt-subscription"],
        model: "gpt-6.2-sol",
        variant: "medium",
      },
      {
        providers: ["openai", "chatgpt-subscription"],
        model: "gpt-6.1-sol",
        variant: "medium",
      },
      {
        providers: ["openai", "chatgpt-subscription", "github-copilot", "opencode"],
        model: "gpt-5.6-sol",
        variant: "medium",
      },
      {
        providers: ["anthropic", "anthropic-api", "github-copilot", "opencode"],
        model: "claude-sonnet-5",
        variant: "low",
      },
      {
        providers: ["qwen-token-plan", "alibaba-token-plan", "qwen-token-plan-cn", "alibaba-token-plan-cn"],
        model: "qwen3.8-max-preview",
        variant: "max",
      },
      {
        providers: ["deepseek", "opencode-go"],
        model: "deepseek-v4-pro",
        variant: "max",
      },
      {
        providers: ["xiaomi", "opencode-go"],
        model: "mimo-v2.5-pro",
        variant: "max",
      },
    ])
  })

  test("unspecified-high follows the approved Opus-first 5-rung chain", () => {
    // given
    const requirement = CATEGORY_MODEL_REQUIREMENTS["unspecified-high"]

    // when
    const chain = requirement.fallbackChain

    // then
    expect(chain).toEqual([
      {
        providers: ["anthropic", "anthropic-api", "github-copilot", "opencode"],
        model: "claude-opus-5-6",
        variant: "medium",
      },
      {
        providers: ["anthropic", "anthropic-api", "github-copilot", "opencode"],
        model: "claude-opus-5-5",
        variant: "medium",
      },
      {
        providers: ["zai-coding-plan", "opencode-go"],
        model: "glm-5.3",
        variant: "max",
      },
      {
        providers: ["kimi-for-coding", "moonshotai", "opencode-go"],
        model: "kimi-k3.1-pro",
        variant: "max",
      },
      {
        providers: ["opencode"],
        model: "kimi-k3",
        variant: "max",
      },
    ])
  })

  test.each(["deep", "visual-engineering"])("%s does not hard-require a primary model", (category) => {
    expect(CATEGORY_MODEL_REQUIREMENTS[category].requiresModel).toBeUndefined()
  })
})
