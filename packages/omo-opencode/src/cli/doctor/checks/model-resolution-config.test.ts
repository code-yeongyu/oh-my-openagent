import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as providers from "../../../shared/connected-providers-cache"
import { checkModels } from "./model-resolution"
import { loadOmoConfig } from "./model-resolution-config"

describe("model-resolution-config", () => {
  let originalHome: string | undefined
  let originalCwd = ""
  let temporaryDirectory = ""

  beforeEach(() => {
    originalHome = process.env.HOME
    originalCwd = process.cwd()
    temporaryDirectory = mkdtempSync(join(tmpdir(), "omo-model-resolution-config-"))
    process.env.HOME = temporaryDirectory
    // loadOmoConfig() walks .omo project layers up from the cwd; starting at the scratch HOME keeps the checkout's ancestors out.
    process.chdir(temporaryDirectory)
  })

  afterEach(() => {
    process.chdir(originalCwd)
    rmSync(temporaryDirectory, { recursive: true, force: true })
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
  })

  function writeConfig(config: object) {
    const path = join(temporaryDirectory, ".omo", "omo.jsonc")
    mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(path, JSON.stringify({ "[opencode]": config }) + "\n")
  }

  it("#given a user omo config #when loading model settings #then reads its opencode view", () => {
    writeConfig({ agents: { atlas: { model: "opencode-go/kimi-k2.6" } } })

    expect(loadOmoConfig().agents?.atlas?.model).toBe("opencode-go/kimi-k2.6")
  })

  it("reports model and reasoning for agent and category chains without a provider cache", async () => {
    // #given
    using models = spyOn(providers, "readProviderModelsCache").mockReturnValue(null)
    using connected = spyOn(providers, "readConnectedProvidersCache").mockReturnValue(null)
    using hasModels = spyOn(providers, "hasProviderModelsCache").mockReturnValue(false)
    using hasConnected = spyOn(providers, "hasConnectedProvidersCache").mockReturnValue(false)
    writeConfig({
      agents: { "multimodal-looker": { models: [{ model: "openai/gpt-6.1-terra", reasoning: "medium" }] } },
      categories: {
        "visual-engineering": { models: [{ model: "anthropic/claude-fable-5-1", reasoning: "high" }] },
        writing: { models: [{ model: "anthropic/claude-opus-5-5", reasoning: "low" }] },
      },
    })

    // #when
    const { details } = await checkModels()

    // #then
    for (const [name, model, reasoning] of [
      ["multimodal-looker", "openai/gpt-6.1-terra", "medium"],
      ["visual-engineering", "anthropic/claude-fable-5-1", "high"],
      ["writing", "anthropic/claude-opus-5-5", "low"],
    ]) {
      expect(details?.find((line) => line.includes(`${name}:`))).toContain(`● ${name}: ${model} (${reasoning})`)
    }
  })

  it("reports the available rung and flags only unavailable enabled chains", async () => {
    // #given
    using cache = spyOn(providers, "readProviderModelsCache").mockReturnValue({
      connected: ["openai"],
      models: { openai: ["gpt-5.4"] },
      updatedAt: "2026-01-01T00:00:00Z",
    })
    const unavailable = { model: "anthropic/claude-opus-5-5", reasoning: "low" }
    writeConfig({
      categories: {
        writing: { models: [unavailable, { model: "openai/gpt-5.4", reasoning: "high" }] },
        "visual-engineering": { models: [unavailable] },
        ultrabrain: { models: [unavailable], disable: true },
      },
    })

    // #when
    const { details, issues } = await checkModels()

    // #then
    expect(details?.find((line) => line.includes("writing:"))).toContain("● writing: openai/gpt-5.4 (high)")
    expect(issues.find((issue) => issue.affects?.includes("visual-engineering"))?.description).toContain(
      unavailable.model,
    )
    expect(details?.some((line) => /[●○] (visual-engineering|ultrabrain):/.test(line))).toBe(false)
    expect(issues.some((issue) => issue.affects?.includes("ultrabrain"))).toBe(false)
  })
})
