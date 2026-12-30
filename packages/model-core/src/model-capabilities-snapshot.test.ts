import { describe, expect, test } from "bun:test"

import {
  buildModelCapabilitiesSnapshotFromModelsDev,
  fetchModelCapabilitiesSnapshot,
} from "./model-capabilities-snapshot"
import { getModelCapabilities } from "./model-capabilities"

describe("model-capabilities-snapshot", () => {
  test("builds a normalized snapshot from models.dev provider data", () => {
    const raw = {
      openai: {
        models: {
          "gpt-5.4": {
            id: "gpt-5.4",
            family: "gpt",
            reasoning: true,
            temperature: false,
            tool_call: true,
            modalities: {
              input: ["text", "image"],
              output: ["text"],
            },
            limit: {
              context: 1_050_000,
              output: 128_000,
            },
          },
        },
      },
    }

    const snapshot = buildModelCapabilitiesSnapshotFromModelsDev(raw)

    expect(snapshot.sourceUrl).toBe("https://models.dev/api.json")
    expect(snapshot.models["gpt-5.4"]).toEqual({
      id: "gpt-5.4",
      family: "gpt",
      reasoning: true,
      temperature: false,
      toolCall: true,
      modalities: {
        input: ["text", "image"],
        output: ["text"],
      },
      limit: {
        context: 1_050_000,
        output: 128_000,
      },
    })
  })

  test("ignores malformed provider entries and missing fields", () => {
    const raw = {
      invalidProvider: null,
      anthropic: {
        models: {
          "claude-sonnet-4-6": {
            reasoning: true,
          },
          "bad-model": "invalid",
        },
      },
      openai: {
        models: {
          "gpt-5.4": {
            id: "GPT-5.4",
            modalities: {
              input: ["text", 1],
            },
          },
        },
      },
    }

    const snapshot = buildModelCapabilitiesSnapshotFromModelsDev(raw)

    expect(snapshot.models["claude-sonnet-4-6"]).toEqual({
      id: "claude-sonnet-4-6",
      reasoning: true,
    })
    expect(snapshot.models["gpt-5.4"]).toEqual({
      id: "GPT-5.4",
      modalities: {
        input: ["text"],
      },
    })
    expect(snapshot.models["bad-model"]).toBeUndefined()
  })

  test("fetches snapshot using injected fetch implementation", async () => {
    const sourceUrl = "https://fixture.local/models.json"
    const fetchImpl = async () =>
      new Response(
        JSON.stringify({
          openai: {
            models: {
              "gpt-5.4": {
                id: "gpt-5.4",
                limit: {
                  output: 128_000,
                },
              },
            },
          },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )

    const snapshot = await fetchModelCapabilitiesSnapshot({ sourceUrl, fetchImpl })

    expect(snapshot.sourceUrl).toBe(sourceUrl)
    expect(snapshot.models["gpt-5.4"]?.limit?.output).toBe(128_000)
  })
  test("#given two providers listing one model id with different limits #when each provider is looked up #then it gets its own entry and an unknown provider keeps the bare fallback", () => {
    // given
    const snapshot = buildModelCapabilitiesSnapshotFromModelsDev({
      "provider-a": {
        models: { "shared-model": { id: "shared-model", limit: { context: 128_000, output: 8_000 } } },
      },
      "provider-b": {
        models: { "shared-model": { id: "shared-model", limit: { context: 1_000_000, output: 64_000 } } },
      },
    })

    // when
    const a = getModelCapabilities({ providerID: "provider-a", modelID: "shared-model", bundledSnapshot: snapshot })
    const b = getModelCapabilities({ providerID: "provider-b", modelID: "shared-model", bundledSnapshot: snapshot })
    const unknown = getModelCapabilities({
      providerID: "provider-c",
      modelID: "shared-model",
      bundledSnapshot: snapshot,
    })

    // then
    expect(a.contextWindow).toBe(128_000)
    expect(a.maxOutputTokens).toBe(8_000)
    expect(b.contextWindow).toBe(1_000_000)
    expect(b.maxOutputTokens).toBe(64_000)
    expect(unknown.contextWindow).toBe(snapshot.models["shared-model"]?.limit?.context)
    expect(snapshot.models["provider-a/shared-model"]?.limit?.context).toBe(128_000)
  })
})
