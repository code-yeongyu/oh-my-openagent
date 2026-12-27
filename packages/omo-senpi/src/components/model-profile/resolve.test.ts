/// <reference types="bun-types" />

import { describe, expect, it } from "bun:test"

import { resolveModelProfile } from "./resolve"

const OPUS = "anthropic/claude-opus-5-6"
const OPUS_SUBSCRIPTION = "anthropic-subscription/claude-opus-5-6"
const OPUS_ZEN = "opencode/claude-opus-5-6"
const OPUS_API = "anthropic-api/claude-opus-5-6"
const FABLE = "anthropic-subscription/claude-fable-5-1"
const FABLE_ZEN = "opencode/claude-fable-5-1"
const KIMI = "moonshotai/kimi-k3.1-pro"
const FLASH = "deepseek/deepseek-flash"
const LUNA = "openai/gpt-5.6-luna-fast"
const SOL_FAST = "chatgpt-subscription/gpt-6-sol-fast"
const SOL_COPILOT = "github-copilot/gpt-6-sol"
const SOL_56 = "chatgpt-subscription/gpt-5.6-sol"
const SOL_56_COPILOT = "github-copilot/gpt-5.6-sol"
const SOL_61 = "chatgpt-subscription/gpt-6.1-sol"
const ASTRA = "chatgpt-subscription/gpt-6-astra"
const ASTRA_62 = "chatgpt-subscription/gpt-6.2-astra"

const DAILY_NORMAL = {
  id: "daily-normal",
  displayName: "Daily · Normal",
  source: "builtin" as const,
  family: "daily" as const,
  tier: "normal" as const,
}

describe("resolveModelProfile", () => {
  it("picks the first rung the registry can serve and names the skipped ones", () => {
    const result = resolveModelProfile({ active: "daily-normal", availableModels: [KIMI, FLASH] })

    expect(result).toEqual({
      kind: "resolved",
      profile: DAILY_NORMAL,
      provider: "moonshotai",
      modelId: "kimi-k3.1-pro",
      reasoning: "max",
      skipped: [OPUS_SUBSCRIPTION, "anthropic-subscription/claude-fable-5-2"],
    })
  })

  it("resolves a rung through its second provider when the first is absent", () => {
    const result = resolveModelProfile({ active: "daily-normal", availableModels: [OPUS_API] })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "anthropic-api",
      modelId: "claude-opus-5-6",
      skipped: [],
    })
  })

  for (const provider of ["chatgpt-subscription", "openai", "github-copilot", "opencode"]) {
    it(`selects gpt-6.1-sol medium over 5.6 with only ${provider} available (#9225)`, () => {
      const result = resolveModelProfile({
        active: "geeky-normal",
        availableModels: [`${provider}/gpt-5.6-sol`, `${provider}/gpt-6.1-sol`],
      })

      expect(result).toMatchObject({ kind: "resolved", provider, modelId: "gpt-6.1-sol", reasoning: "medium" })
    })

    it(`falls back to gpt-5.6-sol medium when only ${provider} serves 5.6 (#9225)`, () => {
      const result = resolveModelProfile({ active: "geeky-normal", availableModels: [`${provider}/gpt-5.6-sol`] })

      expect(result).toMatchObject({ kind: "resolved", provider, modelId: "gpt-5.6-sol", reasoning: "medium" })
    })
  }

  it("treats a value carrying a slash as a literal pin", () => {
    const result = resolveModelProfile({ active: OPUS, availableModels: [FABLE, OPUS] })

    expect(result).toEqual({
      kind: "resolved",
      profile: { id: OPUS, displayName: OPUS, source: "pin" },
      provider: "anthropic",
      modelId: "claude-opus-5-6",
      skipped: [],
    })
  })

  // #16240: only builtin rungs follow their family to a newer member; a pin names exactly the user's model.
  it("keeps a literal pin on the pinned id when a newer family member is listed", () => {
    const result = resolveModelProfile({ active: OPUS, availableModels: [OPUS, "anthropic/claude-opus-5-7"] })

    expect(result).toMatchObject({ kind: "resolved", provider: "anthropic", modelId: "claude-opus-5-6" })
  })

  it("moves a builtin rung to the newest GA member of its family", () => {
    const result = resolveModelProfile({
      active: "daily-normal",
      availableModels: [OPUS_SUBSCRIPTION, "anthropic-subscription/claude-opus-5-7"],
    })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "anthropic-subscription",
      modelId: "claude-opus-5-7",
    })
  })

  // #17742: a tag behind a colon is part of the model's name unless it is a reasoning level.
  describe("model names that carry a colon", () => {
    const TAGGED = "ollama/deepseek-v4.1-flash:1214"
    const BASE = "ollama/deepseek-v4.1-flash"
    const lane = (model: string | { model: string; reasoning: string }) => ({
      profiles: { mine: { models: [model] } },
      active: "mine",
    })

    for (const [name, input, expected] of [
      ["a literal pin", { active: TAGGED }, { modelId: "deepseek-v4.1-flash:1214" }],
      ["a pin with a level", { active: `${TAGGED}:high` }, { modelId: "deepseek-v4.1-flash:1214", reasoning: "high" }],
      ["a profile entry", lane(TAGGED), { modelId: "deepseek-v4.1-flash:1214" }],
      ["an entry with a level", lane(`${TAGGED}:high`), { modelId: "deepseek-v4.1-flash:1214", reasoning: "high" }],
      [
        "an object entry",
        lane({ model: TAGGED, reasoning: "high" }),
        { modelId: "deepseek-v4.1-flash:1214", reasoning: "high" },
      ],
      ["a bare name", lane("deepseek-v4.1-flash:1214"), { modelId: "deepseek-v4.1-flash:1214" }],
    ] as const) {
      it(`keeps the tag of ${name} although the untagged model is listed too`, () => {
        const result = resolveModelProfile({ ...input, availableModels: [BASE, TAGGED] })

        expect(result).toMatchObject({ kind: "resolved", provider: "ollama", ...expected })
        if (!("reasoning" in expected)) expect(result).not.toHaveProperty("reasoning")
      })
    }

    it("keeps a listed name whole even when it ends in a reasoning level", () => {
      const result = resolveModelProfile({
        active: "ollama/model:max",
        availableModels: ["ollama/model", "ollama/model:max"],
      })

      expect(result).toMatchObject({ kind: "resolved", modelId: "model:max" })
      expect(result).not.toHaveProperty("reasoning")
    })

    it("still reads a level behind a name the registry lists without it", () => {
      const result = resolveModelProfile({ active: `${BASE}:max`, availableModels: [BASE] })

      expect(result).toMatchObject({ kind: "resolved", modelId: "deepseek-v4.1-flash", reasoning: "max" })
    })
  })

  it("reports a pin the registry cannot serve as unavailable", () => {
    const result = resolveModelProfile({ active: OPUS, availableModels: [FLASH] })

    expect(result).toEqual({
      kind: "unavailable",
      profile: { id: OPUS, displayName: OPUS, source: "pin" },
      chain: [OPUS],
    })
  })

  it("lets a user entry replace a builtin of the same name wholesale", () => {
    const result = resolveModelProfile({
      profiles: { "daily-normal": { models: [FLASH] } },
      active: "daily-normal",
      availableModels: [OPUS_SUBSCRIPTION, FLASH],
    })

    expect(result).toEqual({
      kind: "resolved",
      profile: { id: "daily-normal", displayName: "Daily · Normal", source: "user", family: "daily", tier: "normal" },
      provider: "deepseek",
      modelId: "deepseek-flash",
      skipped: [],
    })
  })

  it("reports a label-only override as empty instead of falling back to the builtin chain", () => {
    const result = resolveModelProfile({
      profiles: { "daily-normal": { display_name: "House blend" } },
      active: "daily-normal",
      availableModels: [OPUS_SUBSCRIPTION],
    })

    expect(result).toEqual({
      kind: "empty",
      profile: { id: "daily-normal", displayName: "House blend", source: "user", family: "daily", tier: "normal" },
    })
  })

  it("resolves a profile the user added", () => {
    const result = resolveModelProfile({
      profiles: {
        "night-shift": { display_name: "Night shift", models: [{ model: "gpt-5.6-luna-fast", reasoning: "low" }] },
      },
      active: "night-shift",
      availableModels: [LUNA],
    })

    expect(result).toEqual({
      kind: "resolved",
      profile: { id: "night-shift", displayName: "Night shift", source: "user" },
      provider: "openai",
      modelId: "gpt-5.6-luna-fast",
      reasoning: "low",
      skipped: [],
    })
  })

  it("carries a reasoning suffix written on a user chain entry", () => {
    const result = resolveModelProfile({
      profiles: { pair: { models: [`${OPUS}:high`] } },
      active: "pair",
      availableModels: [OPUS],
    })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "anthropic",
      modelId: "claude-opus-5-6",
      reasoning: "high",
    })
  })

  it("reports an empty registry as unavailable and lists the chain", () => {
    const result = resolveModelProfile({ active: "daily-normal", availableModels: [] })

    expect(result).toEqual({
      kind: "unavailable",
      profile: DAILY_NORMAL,
      chain: [OPUS_SUBSCRIPTION, "anthropic-subscription/claude-fable-5-2", "kimi-coding/kimi-k3.1-pro"],
    })
  })

  it("reports an unknown name once, with the known profiles sorted", () => {
    const result = resolveModelProfile({
      profiles: { "night-shift": { models: [LUNA] } },
      active: "nope",
      availableModels: [LUNA],
    })

    expect(result).toEqual({
      kind: "unknown",
      name: "nope",
      known: ["daily-heavy", "daily-normal", "geeky-heavy", "geeky-normal", "night-shift"],
      message:
        'model_profile "nope" is not defined; known profiles: daily-heavy, daily-normal, geeky-heavy, geeky-normal, night-shift',
    })
  })

  it("reports a blank value as unknown rather than silently doing nothing", () => {
    const result = resolveModelProfile({ active: "   ", availableModels: [LUNA] })

    expect(result).toMatchObject({
      kind: "unknown",
      name: "",
      known: ["daily-heavy", "daily-normal", "geeky-heavy", "geeky-normal"],
    })
  })
})

describe("builtin chain routing", () => {
  it("prefers Fable 5.2 at high in daily-heavy when no Opus is served, without changing listed providers", () => {
    // given
    const availableModels = ["opencode/claude-fable-5-2", "anthropic-subscription/claude-fable-5-2", FABLE]
    // when
    const result = resolveModelProfile({ active: "daily-heavy", availableModels })
    // then
    expect(result).toMatchObject({
      kind: "resolved",
      provider: "anthropic-subscription",
      modelId: "claude-fable-5-2",
      reasoning: "high",
    })
  })

  it("resolves daily-normal to a custom models.json provider that is the only one serving its Opus id", () => {
    const result = resolveModelProfile({
      active: "daily-normal",
      availableModels: ["my-claude-proxy/claude-opus-5-6"],
      customProviders: [{ provider: "my-claude-proxy", modelIds: ["claude-opus-5-6"] }],
    })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "my-claude-proxy",
      modelId: "claude-opus-5-6",
      reasoning: "medium",
    })
  })

  it("keeps a listed built-in provider ahead of a custom provider serving the same id", () => {
    const result = resolveModelProfile({
      active: "daily-normal",
      availableModels: ["my-claude-proxy/claude-opus-5-6", OPUS_SUBSCRIPTION],
      customProviders: [{ provider: "my-claude-proxy", modelIds: ["claude-opus-5-6"] }],
    })

    expect(result).toMatchObject({ kind: "resolved", provider: "anthropic-subscription", modelId: "claude-opus-5-6" })
  })

  it("picks the first declared custom provider when two serve the rung's id", () => {
    const result = resolveModelProfile({
      active: "daily-normal",
      availableModels: ["proxy-b/claude-opus-5-6", "proxy-a/claude-opus-5-6"],
      customProviders: [
        { provider: "proxy-a", modelIds: ["claude-opus-5-6"] },
        { provider: "proxy-b", modelIds: ["claude-opus-5-6"] },
      ],
    })

    expect(result).toMatchObject({ kind: "resolved", provider: "proxy-a", modelId: "claude-opus-5-6" })
  })

  it("still skips a gateway's vendor-prefixed copy and an undeclared provider serving the bare id", () => {
    const result = resolveModelProfile({
      active: "daily-normal",
      availableModels: ["opengateway/anthropic/claude-opus-5-6", "openrouter/claude-opus-5-6"],
      customProviders: [{ provider: "opengateway", modelIds: ["claude-opus-5-6"] }],
    })

    expect(result.kind).toBe("unavailable")
  })

  it("keeps daily-heavy on the Claude subscription when an OpenCode Zen key serves the same model", () => {
    const result = resolveModelProfile({ active: "daily-heavy", availableModels: [FABLE_ZEN, FABLE] })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "anthropic-subscription",
      modelId: "claude-fable-5-1",
      reasoning: "xhigh",
    })
  })

  it("keeps daily-normal on the Claude subscription when Zen also serves Opus", () => {
    const result = resolveModelProfile({ active: "daily-normal", availableModels: [OPUS_ZEN, OPUS_SUBSCRIPTION] })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "anthropic-subscription",
      modelId: "claude-opus-5-6",
      reasoning: "medium",
    })
  })

  it("reports the removed capable, deep-work and simple-work ids as unknown", () => {
    const available = [OPUS_SUBSCRIPTION, ASTRA]
    for (const name of ["capable", "deep-work", "simple-work"] as const) {
      const result = resolveModelProfile({ active: name, availableModels: available })
      expect(result).toMatchObject({
        kind: "unknown",
        name,
        known: ["daily-heavy", "daily-normal", "geeky-heavy", "geeky-normal"],
      })
    }
  })

  it("resolves geeky-normal and geeky-heavy to gpt-6.2-astra when the subscription serves it beside GPT-6 Astra", () => {
    expect(resolveModelProfile({ active: "geeky-normal", availableModels: [ASTRA_62, ASTRA, SOL_61] })).toMatchObject({
      kind: "resolved",
      provider: "chatgpt-subscription",
      modelId: "gpt-6.2-astra",
      reasoning: "medium",
    })
    expect(resolveModelProfile({ active: "geeky-heavy", availableModels: [ASTRA_62, ASTRA] })).toMatchObject({
      kind: "resolved",
      provider: "chatgpt-subscription",
      modelId: "gpt-6.2-astra",
      reasoning: "medium",
    })
  })

  it("resolves geeky-normal past GPT-6 Astra to the GPT-6.1 Sol tier when the subscription serves both (#14155)", () => {
    const result = resolveModelProfile({ active: "geeky-normal", availableModels: [ASTRA, SOL_61, SOL_56] })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "chatgpt-subscription",
      modelId: "gpt-6.1-sol",
      reasoning: "medium",
    })
  })

  it("carries the Obsessive caution onto the resolved profile; an overlay inherits it and can replace it", () => {
    const builtin = resolveModelProfile({ active: "geeky-normal", availableModels: [ASTRA_62] })
    expect(builtin).toMatchObject({
      kind: "resolved",
      profile: { caution: "NOT RECOMMENDED FOR WRITING OR EVERYDAY WORK." },
    })

    const inherited = resolveModelProfile({
      profiles: { "geeky-normal": { models: [ASTRA] } },
      active: "geeky-normal",
      availableModels: [ASTRA],
    })
    expect(inherited).toMatchObject({
      kind: "resolved",
      profile: { caution: "NOT RECOMMENDED FOR WRITING OR EVERYDAY WORK." },
    })

    const replaced = resolveModelProfile({
      profiles: { "geeky-normal": { caution: "Handle with care.", models: [ASTRA] } },
      active: "geeky-normal",
      availableModels: [ASTRA],
    })
    expect(replaced).toMatchObject({ kind: "resolved", profile: { caution: "Handle with care." } })
  })

  it("resolves geeky-normal to gpt-6.1-sol medium when the subscription serves it next to gpt-5.6-sol and no Astra", () => {
    const result = resolveModelProfile({ active: "geeky-normal", availableModels: [SOL_56, SOL_61] })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "chatgpt-subscription",
      modelId: "gpt-6.1-sol",
      reasoning: "medium",
    })
  })

  it("resolves geeky-normal to gpt-5.6-sol medium when only Copilot serves it", () => {
    const result = resolveModelProfile({ active: "geeky-normal", availableModels: [SOL_56_COPILOT] })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "github-copilot",
      modelId: "gpt-5.6-sol",
      reasoning: "medium",
    })
  })

  it("prefers the chatgpt-subscription lane over Copilot for geeky-normal gpt-5.6-sol", () => {
    const result = resolveModelProfile({
      active: "geeky-normal",
      availableModels: [SOL_56_COPILOT, SOL_56],
    })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "chatgpt-subscription",
      modelId: "gpt-5.6-sol",
      reasoning: "medium",
    })
  })

  it("does not resolve an unranked GPT-6 Sol id when none of geeky-normal's rungs is served", () => {
    const result = resolveModelProfile({
      active: "geeky-normal",
      availableModels: [SOL_COPILOT, SOL_FAST],
    })

    expect(result.kind).toBe("unavailable")
  })

  it("ranks the openai API lane ahead of an unlisted provider serving geeky-normal gpt-5.6-sol", () => {
    const result = resolveModelProfile({
      active: "geeky-normal",
      availableModels: ["office-gateway/gpt-5.6-sol", "openai/gpt-5.6-sol"],
    })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "openai",
      modelId: "gpt-5.6-sol",
      reasoning: "medium",
    })
  })

  it("never serves a builtin lane from a gateway's copy of its models (#9146)", () => {
    for (const active of ["daily-normal", "daily-heavy", "geeky-normal", "geeky-heavy"]) {
      const result = resolveModelProfile({
        active,
        availableModels: [
          "openrouter/anthropic/claude-opus-5.6",
          "opengateway/anthropic/claude-fable-5-1",
          "opengateway/anthropic/claude-fable-5-2",
          "openrouter/moonshotai/kimi-k3",
          "openrouter/openai/gpt-6-astra",
          "openrouter/openai/gpt-5.6-sol",
          "office-gateway/gpt-5.6-sol",
        ],
      })

      expect(result.kind, active).toBe("unavailable")
    }
  })

  it("lets a user's bare model id, which names no provider, match a gateway", () => {
    const result = resolveModelProfile({
      profiles: { mine: { models: ["gpt-5.6-sol"] } },
      active: "mine",
      availableModels: ["office-gateway/gpt-5.6-sol"],
    })

    expect(result).toMatchObject({ kind: "resolved", provider: "office-gateway", modelId: "gpt-5.6-sol" })
  })

  it("keeps the ChatGPT subscription ahead of the openai API lane for geeky-heavy astra", () => {
    const result = resolveModelProfile({
      active: "geeky-heavy",
      availableModels: ["openai/gpt-6.2-astra", ASTRA_62],
    })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "chatgpt-subscription",
      modelId: "gpt-6.2-astra",
      reasoning: "medium",
    })
  })

  it("resolves geeky-heavy to GPT-6.2 Astra medium", () => {
    const result = resolveModelProfile({ active: "geeky-heavy", availableModels: [ASTRA_62, SOL_FAST] })

    expect(result).toMatchObject({
      kind: "resolved",
      modelId: "gpt-6.2-astra",
      reasoning: "medium",
    })
  })

  it("never serves geeky-heavy from GPT-6 Astra (#14155)", () => {
    const result = resolveModelProfile({
      active: "geeky-heavy",
      availableModels: [ASTRA, "openai/gpt-6-astra", SOL_FAST],
    })

    expect(result.kind).toBe("unavailable")
  })

  it("does not silently take another provider when a user overlay names openai and openai is absent", () => {
    const result = resolveModelProfile({
      profiles: { "geeky-normal": { models: [{ model: "openai/gpt-6-sol", reasoning: "medium" }] } },
      active: "geeky-normal",
      availableModels: ["chatgpt-subscription/gpt-6-sol"],
    })

    expect(result).toMatchObject({ kind: "unavailable" })
  })

  it("walks only the user-listed providers when the first scoped rung is missing", () => {
    const result = resolveModelProfile({
      profiles: {
        "geeky-normal": {
          models: [
            { model: "openai/gpt-6-sol", reasoning: "high" },
            { model: "github-copilot/gpt-6-sol", reasoning: "medium" },
          ],
        },
      },
      active: "geeky-normal",
      availableModels: [SOL_COPILOT, SOL_FAST],
    })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "github-copilot",
      modelId: "gpt-6-sol",
      reasoning: "medium",
    })
  })

  it("still matches an unscoped user model through whichever registry provider serves it", () => {
    const result = resolveModelProfile({
      profiles: { "geeky-normal": { models: [{ model: "gpt-6-sol", reasoning: "medium" }] } },
      active: "geeky-normal",
      availableModels: ["chatgpt-subscription/gpt-6-sol"],
    })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "chatgpt-subscription",
      modelId: "gpt-6-sol",
      reasoning: "medium",
    })
  })

  it("selects the named provider when a scoped user rung is present", () => {
    const result = resolveModelProfile({
      profiles: { "geeky-normal": { models: [{ model: "openai/gpt-6-sol", reasoning: "high" }] } },
      active: "geeky-normal",
      availableModels: ["openai/gpt-6-sol", "chatgpt-subscription/gpt-6-sol"],
    })

    expect(result).toMatchObject({
      kind: "resolved",
      provider: "openai",
      modelId: "gpt-6-sol",
      reasoning: "high",
    })
  })

  it("keeps geeky-normal family/tier when a user replaces the chain with an openai model and does not merge builtin rungs", () => {
    const result = resolveModelProfile({
      profiles: { "geeky-normal": { models: [{ model: "openai/gpt-6-sol", reasoning: "high" }] } },
      active: "geeky-normal",
      availableModels: [SOL_FAST, "openai/gpt-6-sol"],
    })

    expect(result).toEqual({
      kind: "resolved",
      profile: {
        id: "geeky-normal",
        displayName: "Obsessive · Normal",
        caution: "NOT RECOMMENDED FOR WRITING OR EVERYDAY WORK.",
        source: "user",
        family: "geeky",
        tier: "normal",
      },
      provider: "openai",
      modelId: "gpt-6-sol",
      reasoning: "high",
      skipped: [],
    })
  })

  // Default contract (#13547): Daily · Normal runs only Opus 5.6, Fable 5.2 and Kimi K3.1 Pro, so GLM on any lane is not a rung.
  it("leaves daily-normal unavailable when only GLM is served", () => {
    const result = resolveModelProfile({
      active: "daily-normal",
      availableModels: ["zai/glm-5.3", "zai-coding-plan/glm-5.3", "opencode-go/glm-5.3"],
    })

    expect(result.kind).toBe("unavailable")
  })

  it.each([
    ["ollama/deepseek-v4.1-flash:priority", undefined],
    ["ollama/deepseek-v4.1-flash:high:priority", "high"],
    ["ollama/deepseek-v4.1-flash:High", "high"],
  ])("runs the listed model for %s in a pin and in a profile entry", (name, reasoning) => {
    const availableModels = ["ollama/deepseek-v4.1-flash"]
    const profiles = { mine: { models: [name] } }
    for (const input of [{ active: name }, { active: "mine", profiles }]) {
      const result = resolveModelProfile({ ...input, availableModels })
      expect(result).toMatchObject({ kind: "resolved", modelId: "deepseek-v4.1-flash" })
      expect(result.kind === "resolved" ? result.reasoning : "none").toBe(reasoning)
    }
  })
})
