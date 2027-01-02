import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createChatParamsHandler, type ChatParamsOutput } from "./chat-params"
import * as dataPathModule from "../shared/data-path"
import * as sharedModule from "../shared"
import {
  clearSessionPromptParams,
  getSessionPromptParams,
  setSessionPromptParams,
} from "../shared/session-prompt-params-state"

describe("createChatParamsHandler", () => {
  let tempCacheRoot = ""
  let getCacheDirSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    tempCacheRoot = mkdtempSync(join(tmpdir(), "chat-params-cache-"))
    getCacheDirSpy = spyOn(dataPathModule, "getOmoOpenCodeCacheDir").mockReturnValue(
      join(tempCacheRoot, "oh-my-opencode"),
    )
    sharedModule.writeProviderModelsCache({ connected: [], models: {} })
  })

  afterEach(() => {
    clearSessionPromptParams("ses_chat_params")
    clearSessionPromptParams("ses_chat_params_temperature")
    clearSessionPromptParams("ses_chat_params_variant_reasoning")
    sharedModule.writeProviderModelsCache({ connected: [], models: {} })
    getCacheDirSpy?.mockRestore()
    if (tempCacheRoot) {
      rmSync(tempCacheRoot, { recursive: true, force: true })
    }
  })

  test("applies stored prompt params for the session", async () => {
    //#given
    sharedModule.writeProviderModelsCache({
      connected: ["openai"],
      models: {
        openai: [
          {
            id: "gpt-5.4",
            name: "GPT-5.4",
            temperature: true,
            reasoning: true,
            variants: {
              low: {},
              high: {},
            },
            limit: { output: 128_000 },
          },
        ],
      },
    })

    setSessionPromptParams("ses_chat_params_temperature", {
      temperature: 0.4,
      topP: 0.7,
      maxOutputTokens: 4096,
      options: {
        reasoningEffort: "high",
        thinking: { type: "disabled" },
      },
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params_temperature",
      agent: { name: "oracle" },
      model: { providerID: "openai", modelID: "gpt-5.4" },
      provider: { id: "openai" },
      message: {},
    }

    const output: ChatParamsOutput = {
      temperature: 0.1,
      topP: 1,
      topK: 1,
      options: { existing: true },
    }

    //#when
    await handler(input, output)

    //#then
    expect(output).toEqual({
      temperature: 0.4,
      topP: 0.7,
      topK: 1,
      maxOutputTokens: 4096,
      options: {
        existing: true,
        reasoningEffort: "high",
        thinking: { type: "disabled" },
      },
    })
    expect(getSessionPromptParams("ses_chat_params_temperature")).toEqual({
      temperature: 0.4,
      topP: 0.7,
      maxOutputTokens: 4096,
      options: {
        reasoningEffort: "high",
        thinking: { type: "disabled" },
      },
    })
  })

  test("clears stale provider reasoningEffort when session reasoning rides the variant channel (#6614)", async () => {
    //#given - explicit user reasoning was routed to the xhigh variant preset, while
    // OpenCode pre-populated its own default effort into the outgoing options
    sharedModule.writeProviderModelsCache({
      connected: ["openai"],
      models: {
        openai: [
          {
            id: "gpt-5.4",
            name: "GPT-5.4",
            temperature: true,
            reasoning: true,
            variants: {
              low: {},
              medium: {},
              high: {},
              xhigh: {},
            },
            limit: { output: 128_000 },
          },
        ],
      },
    })
    setSessionPromptParams("ses_chat_params_variant_reasoning", {
      reasoningViaVariant: true,
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params_variant_reasoning",
      agent: { name: "oracle" },
      model: { providerID: "openai", modelID: "gpt-5.4" },
      provider: { id: "openai" },
      message: { variant: "xhigh" },
    }

    const output: ChatParamsOutput = {
      options: { reasoningEffort: "medium" },
    }

    //#when
    await handler(input, output)

    //#then - the requested xhigh variant reaches the provider without the lingering
    // medium effort clobbering it
    expect(output.options).toEqual({})
    expect(input.message.variant).toBe("xhigh")
  })

  test("drops gpt-5.4 temperature and clamps maxOutputTokens from bundled model capabilities", async () => {
    //#given: the cap comes from the bundled catalog, so a models.dev refresh that moves it keeps this test true (#10283)
    const requestedMaxOutputTokens = 200_000
    const bundled = sharedModule.getModelCapabilities({ providerID: "openai", modelID: "gpt-5.4" })
    expect(bundled.supportsTemperature).toBe(false)
    expect(bundled.maxOutputTokens).toBeLessThan(requestedMaxOutputTokens)
    setSessionPromptParams("ses_chat_params_temperature", {
      temperature: 0.7,
      maxOutputTokens: requestedMaxOutputTokens,
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params_temperature",
      agent: { name: "oracle" },
      model: { providerID: "openai", modelID: "gpt-5.4" },
      provider: { id: "openai" },
      message: {},
    }

    const output: ChatParamsOutput = {
      temperature: 0.1,
      topP: 1,
      topK: 1,
      options: {},
    }

    //#when
    await handler(input, output)

    //#then
    expect(output).toEqual({
      topP: 1,
      topK: 1,
      maxOutputTokens: bundled.maxOutputTokens,
      options: {},
    })
  })

  test("drops unsupported reasoning settings from bundled model capabilities", async () => {
    //#given
    setSessionPromptParams("ses_chat_params", {
      temperature: 0.4,
      options: {
        reasoningEffort: "high",
        thinking: { type: "enabled", budgetTokens: 4096 },
      },
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: { providerID: "openai", modelID: "gpt-4.1" },
      provider: { id: "openai" },
      message: {},
    }

    const output = {
      temperature: 0.1,
      topP: 1,
      topK: 1,
      options: {},
    }

    //#when
    await handler(input, output)

    //#then
    expect(output).toEqual({
      temperature: 0.4,
      topP: 1,
      topK: 1,
      options: {},
    })
  })

  test("falls back to default maxOutputTokens when stored and compatibility tokens are non-positive", async () => {
    //#given
    const logSpy = spyOn(sharedModule, "log").mockImplementation(() => undefined)
    setSessionPromptParams("ses_chat_params", {
      maxOutputTokens: 0,
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: { providerID: "custom-provider", modelID: "custom-model" },
      provider: { id: "custom-provider" },
      message: {},
    }

    const output: ChatParamsOutput = {
      topP: 1,
      topK: 1,
      maxOutputTokens: 0,
      options: {},
    }

    //#when
    await handler(input, output)

    //#then
    expect(output.maxOutputTokens).toBe(4096)
    expect(logSpy).toHaveBeenCalledWith("[plugin] maxOutputTokens=0 is non-positive; using safe fallback 4096")

    logSpy.mockRestore()
  })

  test("uses safe fallback instead of model max when stored maxOutputTokens is non-positive", async () => {
    //#given
    setSessionPromptParams("ses_chat_params", {
      maxOutputTokens: -1,
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: { providerID: "openai", modelID: "gpt-5.4" },
      provider: { id: "openai" },
      message: {},
    }

    const output: ChatParamsOutput = {
      topP: 1,
      topK: 1,
      maxOutputTokens: -1,
      options: {},
    }

    //#when
    await handler(input, output)

    //#then
    expect(output.maxOutputTokens).toBe(4096)
  })

  test("applies stored params and live limits for the SDK provider context", async () => {
    //#given
    setSessionPromptParams("ses_chat_params", {
      temperature: 0.4,
      topP: 0.7,
      maxOutputTokens: 16_000,
      options: { thinking: { type: "enabled", budgetTokens: 4096 } },
    })
    const input = {
      sessionID: "ses_chat_params",
      agent: "oracle",
      model: {
        providerID: "custom-provider",
        id: "live-capability-model",
        capabilities: { temperature: false, reasoning: false },
        limit: { output: 8192 },
      },
      provider: { source: "config", info: { id: "custom-provider" }, options: {} },
      message: {},
    }
    const output: ChatParamsOutput = {
      temperature: 0.1,
      topP: 1,
      maxOutputTokens: 2048,
      options: { existing: true },
    }

    //#when
    await createChatParamsHandler()(input, output)

    //#then
    expect(output).toEqual({
      topP: 0.7,
      maxOutputTokens: 8192,
      options: { existing: true },
    })
  })

  test("prefers the live model over stale cached capabilities", async () => {
    //#given
    sharedModule.writeProviderModelsCache({
      connected: ["custom-provider"],
      models: {
        "custom-provider": [
          {
            id: "live-capability-model",
            temperature: false,
            reasoning: false,
            variants: { low: {} },
            limit: { output: 2048 },
          },
        ],
      },
    })
    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: {
        providerID: "custom-provider",
        id: "live-capability-model",
        capabilities: { temperature: true, reasoning: true },
        variants: { low: {}, high: {} },
        limit: { output: 8192 },
      },
      provider: { id: "custom-provider" },
      message: { variant: "high" },
    }
    const output: ChatParamsOutput = {
      temperature: 0.4,
      maxOutputTokens: 16_000,
      options: { thinking: { type: "enabled", budgetTokens: 4096 } },
    }

    //#when
    await createChatParamsHandler()(input, output)

    //#then
    expect(input.message.variant).toBe("high")
    expect(output).toEqual({
      temperature: 0.4,
      maxOutputTokens: 8192,
      options: { thinking: { type: "enabled", budgetTokens: 4096 } },
    })
  })
})
