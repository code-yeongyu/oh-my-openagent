import { describe, expect, test } from "bun:test"

import { allowedFallbackChain, allowedFallbackModels, gateDelegatedRoute } from "./delegation-allowed-providers"

// omo#10378: the omo-opencode edition's gate for a delegated child's route under task.allowedProviders.
const CHAIN = [
  { providers: ["opengateway", "opencodex"], model: "deepseek/deepseek-v4-pro" },
  { providers: ["opengateway"], model: "glm-5.3" },
]

describe("gateDelegatedRoute", () => {
  test("#given no allowlist #when gated #then the route and chain pass unchanged", () => {
    const model = { providerID: "opengateway", modelID: "deepseek/deepseek-v4-pro" }
    expect(gateDelegatedRoute(model, CHAIN, undefined)).toEqual({ ok: true, fallbackChain: CHAIN })
    expect(gateDelegatedRoute(undefined, undefined, undefined).ok).toBe(true)
  })

  test("#given an unlisted provider #when gated #then it is refused naming the provider, the model and the setting", () => {
    const gate = gateDelegatedRoute({ providerID: "opengateway", modelID: "deepseek/deepseek-v4-pro" }, CHAIN, [
      "opencodex",
    ])
    const error = gate.ok ? "" : gate.error
    expect(error).toContain('"opengateway"')
    expect(error).toContain("opengateway/deepseek/deepseek-v4-pro")
    expect(error).toContain("task.allowedProviders")
  })

  test("#given no resolved model #when gated under an allowlist #then it is refused: an inherited route is not proven", () => {
    const gate = gateDelegatedRoute(undefined, CHAIN, ["opencodex"])
    expect(gate.ok ? "" : gate.error).toContain("task.allowedProviders")
  })

  test("#given a listed provider #when gated #then the chain keeps only listed providers", () => {
    expect(gateDelegatedRoute({ providerID: "opencodex", modelID: "glm-5.3" }, CHAIN, ["opencodex"])).toEqual({
      ok: true,
      fallbackChain: [{ providers: ["opencodex"], model: "deepseek/deepseek-v4-pro" }],
    })
    expect(allowedFallbackChain(CHAIN, [])).toEqual([])
  })

  test("#given runtime fallback entries #when filtered #then strings and objects on unlisted providers are dropped", () => {
    expect(
      allowedFallbackModels(
        [
          "opengateway/deepseek/deepseek-v4-pro(high)",
          { model: "opencodex/glm-5.3" },
          { model: "opengateway/glm-5.3" },
          "glm-5.3",
        ],
        ["opencodex"],
      ),
    ).toEqual([{ model: "opencodex/glm-5.3" }])
  })
})
