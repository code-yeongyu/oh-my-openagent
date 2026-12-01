import { describe, expect, test } from "bun:test"

import { AuthStorage, ModelRegistry } from "../../../senpi-test-runtime"
import { createLaunch } from "../control/create-launch"
import { matchModel } from "./model-match"
import { listModels } from "./models-op"

const model = (id: string, name: string) => ({
  id,
  name,
  reasoning: false,
  input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 1024,
})

// A real senpi registry: "keyed" has a credential, so its models are available; "unkeyed" has none. Both offer
// "shared-1", and "keyed" offers an id with a slash, as router providers do.
async function registry() {
  const real = ModelRegistry.inMemory(AuthStorage.inMemory({ keyed: { type: "api_key", key: "synthetic-key" } }))
  for (const provider of ["keyed", "unkeyed"])
    real.registerProvider(provider, {
      api: "openai-completions",
      baseUrl: "https://example.invalid",
      ...(provider === "keyed" ? { apiKey: "KEYED_API_KEY" } : {}),
      models: [model("shared-1", "Shared One"), ...(provider === "keyed" ? [model("vendor/routed-2", "Routed")] : [])],
    })
  await real.refresh({ allowNetwork: false })
  return real
}

describe("models", () => {
  test("#given a registry with a keyed and an unkeyed provider #when models lists them #then every listed id is one thread_set_model and thread_create resolve to that same model", async () => {
    // given
    const real = await registry()

    // when
    const result = await listModels({}, { modelRegistry: real })

    // then
    if (result.kind !== "ok" || !("models" in result)) throw new Error(`models failed: ${JSON.stringify(result)}`)
    const ids = result.models.map((entry) => entry.id)
    expect(ids.toSorted()).toEqual(["keyed/shared-1", "keyed/vendor/routed-2"])
    const catalog = real.getAvailable().map(({ provider, id, name }) => ({ provider, id, name }))
    for (const id of ids) {
      const matched = matchModel(catalog, id, undefined)
      expect(matched.kind === "match" ? `${matched.model.provider}/${matched.model.id}` : matched).toBe(id)
      const launch = createLaunch({ model: id }, undefined)
      if ("kind" in launch) throw new Error(`thread_create refused ${id}: ${JSON.stringify(launch)}`)
      const { provider, modelId } = launch.profile
      expect(provider === undefined || modelId === undefined ? undefined : real.find(provider, modelId)?.id).toBe(
        id.slice(id.indexOf("/") + 1),
      )
    }
  })

  test("#given a host that gives its tools no model registry #when models is asked #then it answers unsupported", async () => {
    // when
    const result = await listModels({}, {})

    // then
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { reason: "models_unlisted" } },
    })
  })
})
