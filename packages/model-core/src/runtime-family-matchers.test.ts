import { describe, expect, test } from "bun:test"

import { AGENT_MODEL_REQUIREMENTS } from "./agent-model-requirements"
import { LATEST_MODEL_BY_FAMILY } from "./latest-models"
import { ruleLearnerId, canLearnRules, newestFamilyModelOnProvider } from "./model-family-matchers"
import { resolveModelPipeline } from "./model-resolution-pipeline"

const sisyphusChain = AGENT_MODEL_REQUIREMENTS.sisyphus.fallbackChain

function resolveSisyphus(available: string[], connectedProviders: string[] | null = ["anthropic"]) {
  return resolveModelPipeline({
    constraints: { availableModels: new Set(available), connectedProviders },
    policy: { fallbackChain: sisyphusChain },
  })
}

describe("runtime family matchers", () => {
  test("#given a registry listing a newer GA Opus #when resolving Sisyphus #then the newest Opus is chosen with no code change", () => {
    const result = resolveSisyphus([`anthropic/${LATEST_MODEL_BY_FAMILY.claudeOpus}`, "anthropic/claude-opus-5-7"])

    expect(result?.model).toBe("anthropic/claude-opus-5-7")
    expect(result?.variant).toBe("max")
  })

  test("#given a registry listing only a newer Opus #when resolving Sisyphus #then the family matcher still finds it", () => {
    expect(resolveSisyphus(["anthropic/claude-opus-5-7"])?.model).toBe("anthropic/claude-opus-5-7")
  })

  test("#given an empty registry #when resolving Sisyphus #then the literal fallback id is used", () => {
    expect(resolveSisyphus([])?.model).toBe(`anthropic/${LATEST_MODEL_BY_FAMILY.claudeOpus}`)
  })

  test("#given preview and dated ids newer than the GA model #when resolving Sisyphus #then they are not chosen", () => {
    const result = resolveSisyphus([
      `anthropic/${LATEST_MODEL_BY_FAMILY.claudeOpus}`,
      "anthropic/claude-opus-6-preview",
      "anthropic/claude-opus-6-0-beta",
      "anthropic/claude-opus-6-20270101",
    ])

    expect(result?.model).toBe(`anthropic/${LATEST_MODEL_BY_FAMILY.claudeOpus}`)
  })

  test("#given a user model override #when a newer family model is available #then the override still wins", () => {
    const result = resolveModelPipeline({
      intent: { userModel: "anthropic/claude-opus-4-6" },
      constraints: { availableModels: new Set(["anthropic/claude-opus-5-7"]) },
      policy: { fallbackChain: sisyphusChain },
    })

    expect(result).toEqual({ model: "anthropic/claude-opus-4-6", provenance: "override" })
  })

  test("#given an older family member than the shipped literal #when resolving #then the matcher never downgrades", () => {
    expect(resolveSisyphus(["anthropic/claude-opus-5-1"], null)).toBeUndefined()
  })

  // Architecture contract: a latest id its own family pattern cannot parse would silently disable the
  // matcher (no floor), so every bump of LATEST_MODEL_BY_FAMILY must keep matching. kimiK3 is a pin.
  test("#given each shipped latest id #when the provider lists only it #then its family matcher selects it", () => {
    for (const [family, id] of Object.entries(LATEST_MODEL_BY_FAMILY)) {
      const selected = newestFamilyModelOnProvider(id, "p", new Set([`p/${id}`]))
      expect({ family, selected }).toEqual({ family, selected: family === "kimiK3" ? null : `p/${id}` })
    }
  })

  test("#given a deliberate older rung #when a newer family model is available #then the older rung stays literal", () => {
    const result = resolveModelPipeline({
      constraints: { availableModels: new Set(["openai/gpt-5.6-sol", "openai/gpt-6.3-sol"]) },
      policy: { fallbackChain: [{ providers: ["openai"], model: "gpt-5.6-sol" }] },
    })

    expect(result?.model).toBe("openai/gpt-5.6-sol")
  })
})

test("#given provider copies #when checking rule learning #then only the tested model and its snapshots qualify", () => {
  // given
  const id = "gpt-6.3-astra"
  // when
  const copies = ["vendor/" + id, "relay/vendor/" + id + "-20261231:high", id + "-2026-12-31 (low)"]
  // then
  for (const model of copies) expect(canLearnRules(model)).toBe(true)
  expect(ruleLearnerId("opengateway/anthropic/claude-opus-5-6")).toBe(ruleLearnerId("anthropic/claude-opus-5-6"))
  expect(ruleLearnerId("claude-opus-5-5")).not.toBe(ruleLearnerId("claude-opus-5-6"))
  for (const base of ["gpt-6.2-astra", "gpt-6.3-astra"]) {
    expect(ruleLearnerId(base + "-fast")).not.toBe(ruleLearnerId(base))
    expect(ruleLearnerId(base, "priority")).toBe(ruleLearnerId(base + "-fast"))
  }
  for (const model of [
    "unknown",
    id + "-mini",
    id + "(fast)",
    id + "-20260230",
    "gpt-6.2-astra-fast",
    "gpt-6-luna",
    "gpt-6-luna-fast",
    "claude-haiku-5-5",
  ])
    expect(canLearnRules(model)).toBe(false)
})
