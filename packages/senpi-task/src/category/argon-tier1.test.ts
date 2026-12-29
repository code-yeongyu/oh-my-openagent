import { describe, expect, test } from "bun:test"

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadSenpiBarrel } from "../lazy/senpi-barrel"
import { resolveCategory } from "./resolver"
import type { SenpiModelPort, SenpiModelRegistryPort } from "./types"

const ARGON = "gemini-4-argon"

function model(provider: string, id: string): SenpiModelPort {
  return { provider, id }
}

function registry(models: readonly SenpiModelPort[]): SenpiModelRegistryPort<SenpiModelPort> {
  return {
    getAvailable: () => models,
    find: (provider: string, id: string) => models.find((entry) => entry.provider === provider && entry.id === id),
  }
}

function expectResolved(result: ReturnType<typeof resolveCategory<SenpiModelPort>>) {
  if (result.kind !== "resolved") throw new Error(`expected resolved, got ${result.kind}`)
  return result
}

describe("visual-engineering routing with Argon available", () => {
  test("visual-engineering uses the API at max without a subscription", () => {
    const models = registry([model("google", ARGON), model("anthropic", "claude-fable-5-2")])
    const visual = expectResolved(resolveCategory("visual-engineering", {}, models))
    expect(visual.modelSelection).toMatchObject({ selectedModel: "anthropic/claude-fable-5-2", matchedFallback: true })
    expect(visual.spec.variant).toBe("max")
  })

  test("a registry with only Argon cannot serve visual-engineering by default", () => {
    const models = registry([model("google", ARGON)])
    expect(resolveCategory("visual-engineering", {}, models).kind).toBe("model_unavailable")
  })

  test("an explicit visual model still wins over the subscription default", () => {
    const models = registry([model("anthropic-subscription", "claude-fable-5-2"), model("google", ARGON)])
    const config = { categories: { "visual-engineering": { model: `google/${ARGON}`, variant: "low" } } }

    const visual = expectResolved(resolveCategory("visual-engineering", config, models))

    expect(visual.modelSelection).toMatchObject({ selectedModel: `google/${ARGON}`, source: "user" })
    expect(visual.spec.variant).toBe("low")
  })

  test("an Argon-only registry cannot serve the former writing lane without an override", () => {
    const result = resolveCategory("writing", {}, registry([model("google", ARGON)]))
    expect(result).toMatchObject({ kind: "model_unavailable", category: "unspecified-low" })
  })

  test("visual-engineering keeps the subscription-first rung ahead of Argon and the API", () => {
    const models = registry([
      model("google", ARGON),
      model("anthropic", "claude-fable-5-2"),
      model("anthropic-subscription", "claude-fable-5-2"),
      model("anthropic", "claude-opus-5-5"),
    ])

    const visual = expectResolved(resolveCategory("visual-engineering", {}, models))

    expect(visual.modelSelection).toMatchObject({
      selectedModel: "anthropic-subscription/claude-fable-5-2",
      matchedFallback: false,
    })
    expect(visual.spec.variant).toBe("max")
    expect(visual.spec.fallback_models?.map((entry) => entry.model_id)).not.toContain(ARGON)
  })

  test("#given Fable 5.1 and Opus #when visual-engineering resolves #then the previous Fable wins", () => {
    const models = registry([model("anthropic", "claude-fable-5-1"), model("anthropic", "claude-opus-5-5")])

    const visual = expectResolved(resolveCategory("visual-engineering", {}, models))

    expect([visual.spec.provider, visual.spec.modelId, visual.spec.variant]).toEqual([
      "anthropic",
      "claude-fable-5-1",
      "max",
    ])
    expect(visual.spec.fallback_models?.map((entry) => entry.model_id)).toEqual(["claude-opus-5-5"])
  })

  test("the pinned catalog keeps Fable for visual work and honors an explicit Argon pin when served", async () => {
    const senpi = await loadSenpiBarrel()
    const root = mkdtempSync(join(tmpdir(), "senpi-task-10187-"))
    try {
      const agentDir = join(root, "agent")
      mkdirSync(agentDir, { recursive: true })
      const authPath = join(agentDir, "auth.json")
      writeFileSync(
        authPath,
        JSON.stringify({
          anthropic: { type: "api_key", key: "test-key" },
          google: { type: "api_key", key: "test-key" },
        }),
      )
      const modelRuntime = await senpi.ModelRuntime.create({ agentDir, authPath, allowModelNetwork: false })
      const live = new senpi.ModelRegistry(modelRuntime)
      const servesArgon = live
        .getAvailable()
        .some((entry) => entry.provider === "google" && entry.id === "gemini-4-argon")

      const visual = expectResolved(resolveCategory("visual-engineering", {}, live))
      const pinned = resolveCategory(
        "visual-engineering",
        { categories: { "visual-engineering": { model: `google/${ARGON}`, variant: "low" } } },
        live,
      )

      expect([visual.spec.provider, visual.spec.modelId, visual.spec.variant]).toEqual([
        "anthropic",
        live.getAvailable().some((entry) => entry.provider === "anthropic" && entry.id === "claude-fable-5-2")
          ? "claude-fable-5-2"
          : "claude-fable-5-1",
        "max",
      ])
      if (servesArgon) {
        expect(expectResolved(pinned).spec).toMatchObject({ provider: "google", modelId: ARGON, variant: "low" })
      } else {
        expect(pinned.kind).toBe("model_unavailable")
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
