import { describe, expect, test } from "bun:test"

import type { OmoConfig } from "@oh-my-opencode/omo-config-core"

import { describeModelChains, type ModelChainEntry } from "./index"

const SELECTORS = [
  "anthropic/claude-fable-5-2",
  "anthropic/claude-fable-5-1",
  "anthropic/claude-opus-5-6",
  "anthropic/claude-opus-5-5",
  "kimi-for-coding/k3.1-pro",
  "kimi-for-coding/kimi-for-coding-highspeed",
]
const MODELS = SELECTORS.map((selector) => ({
  provider: selector.slice(0, selector.indexOf("/")),
  id: selector.slice(selector.indexOf("/") + 1),
}))
const REGISTRY = {
  getAvailable: () => MODELS,
  find: (provider: string, id: string) => MODELS.find((model) => model.provider === provider && model.id === id),
}

function entry(config: OmoConfig, kind: "categories" | "agents", name: string): ModelChainEntry {
  const found = describeModelChains(config, REGISTRY)[kind].find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`no ${kind} entry named ${name}`)
  return found
}

describe("describeModelChains", () => {
  test("#given a builtin-only category #when described #then the runtime chain is the builtin rungs in order", () => {
    // when
    const visual = entry({}, "categories", "visual-engineering")

    // then
    expect(visual).toEqual({
      kind: "category",
      name: "visual-engineering",
      status: "resolved",
      primary: "anthropic/claude-fable-5-2",
      runtime: [
        "anthropic/claude-fable-5-2",
        "anthropic/claude-fable-5-1",
        "anthropic/claude-opus-5-6",
        "anthropic/claude-opus-5-5",
        "kimi-for-coding/k3.1-pro",
      ],
      rungs: [
        { model: "anthropic/claude-fable-5-2", source: "built-in", state: "primary" },
        { model: "anthropic/claude-fable-5-1", source: "built-in", state: "fallback" },
        { model: "anthropic/claude-opus-5-6", source: "built-in", state: "fallback" },
        { model: "anthropic/claude-opus-5-5", source: "built-in", state: "fallback" },
        { model: "kimi-for-coding/k3.1-pro", source: "built-in", state: "fallback" },
      ],
    })
  })

  test("#given an omo.json override on a later rung #when described #then the earlier builtin rung is not reached and the later one is appended", () => {
    // given
    const config: OmoConfig = { categories: { "visual-engineering": { model: "anthropic/claude-opus-5-6" } } }

    // when
    const visual = entry(config, "categories", "visual-engineering")

    // then
    expect(visual.runtime).toEqual([
      "anthropic/claude-opus-5-6",
      "anthropic/claude-opus-5-5",
      "kimi-for-coding/k3.1-pro",
    ])
    expect(visual.rungs).toEqual([
      { model: "anthropic/claude-opus-5-6", source: "omo.json", state: "primary" },
      { model: "anthropic/claude-fable-5-2", source: "built-in", state: "not-reached" },
      { model: "anthropic/claude-fable-5-1", source: "built-in", state: "not-reached" },
      { model: "anthropic/claude-opus-5-5", source: "built-in", state: "fallback" },
      { model: "kimi-for-coding/k3.1-pro", source: "built-in", state: "fallback" },
    ])
  })

  test("#given exclude_models #when described #then the excluded rung is named with the entry and the next rung leads", () => {
    // given
    const config: OmoConfig = { exclude_models: ["claude-fable-*"] }

    // when
    const report = describeModelChains(config, REGISTRY)
    const visual = entry(config, "categories", "visual-engineering")

    // then
    expect(report.excludeModels).toEqual(["claude-fable-*"])
    expect(visual.primary).toBe("anthropic/claude-opus-5-6")
    expect(visual.rungs[0]).toEqual({
      model: "anthropic/claude-fable-5-2",
      source: "built-in",
      state: "excluded",
      excludedBy: "claude-fable-*",
    })
    expect(visual.rungs[1]).toEqual({
      model: "anthropic/claude-fable-5-1",
      source: "built-in",
      state: "excluded",
      excludedBy: "claude-fable-*",
    })
  })

  test("#given a builtin agent with rungs nobody is logged in for #when described #then those rungs are marked no-login with their providers", () => {
    // when
    const explore = entry({}, "agents", "explore")

    // then
    expect(explore.status).toBe("resolved")
    expect(explore.runtime).toEqual(["kimi-for-coding/kimi-for-coding-highspeed"])
    expect(explore.rungs.slice(0, 2)).toEqual([
      { model: "kimi-for-coding/kimi-for-coding-highspeed", source: "built-in", state: "primary" },
      {
        model: "gpt-6-luna-fast",
        source: "built-in",
        state: "no-login",
        providers: ["chatgpt-subscription", "openai"],
      },
    ])
  })

  test("#given an omo.json agent and a disabled category #when described #then the agent's own rung is tagged omo.json and the category says disabled", () => {
    // given
    const config: OmoConfig = {
      agents: { scout: { models: ["anthropic/claude-opus-5-6"] } },
      categories: { "visual-engineering": { disable: true } },
    }

    // when
    const scout = entry(config, "agents", "scout")
    const visual = entry(config, "categories", "visual-engineering")

    // then
    expect(scout.rungs).toEqual([{ model: "anthropic/claude-opus-5-6", source: "omo.json", state: "primary" }])
    expect(visual.status).toBe("disabled")
    expect(visual.runtime).toEqual([])
  })
})
