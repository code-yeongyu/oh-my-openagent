import { describe, expect, test } from "bun:test"

import { ALLOWED_PROVIDERS_SETTING, allowedProvidersRefusal, disallowedProvider } from "./allowed-providers"

// omo#10378: task.allowedProviders is an opt-in, fail-closed delegation allowlist keyed on the provider a model routes to.
describe("disallowedProvider", () => {
  test("#given no allowlist #when checking any model #then nothing is refused (today's behavior)", () => {
    expect(disallowedProvider("opengateway/deepseek/deepseek-v4-pro:high", undefined)).toBeUndefined()
  })

  test("#given an allowlist #when the provider is listed #then the model is allowed, gateway-style ids included", () => {
    expect(disallowedProvider("opencodex/deepseek/deepseek-v4-pro:high", ["opencodex"])).toBeUndefined()
  })

  test("#given an allowlist #when the provider is not listed #then its provider is returned, never the nested vendor", () => {
    expect(disallowedProvider("opengateway/deepseek/deepseek-v4-pro:high", ["opencodex"])).toBe("opengateway")
    expect(disallowedProvider("opencodex2/m", ["opencodex"])).toBe("opencodex2")
  })

  test("#given an allowlist #when a model names no provider #then it is refused, since its route cannot be proven", () => {
    expect(disallowedProvider("deepseek-v4-pro", ["opencodex"])).toBe("")
    expect(disallowedProvider("/m", ["opencodex"])).toBe("")
  })

  test("#given an empty allowlist #when checking #then every provider is refused", () => {
    expect(disallowedProvider("opencodex/m", [])).toBe("opencodex")
  })
})

describe("allowedProvidersRefusal", () => {
  test("names the provider, the model and the setting", () => {
    const message = allowedProvidersRefusal("opengateway/deepseek/deepseek-v4-pro", ["opencodex"])
    expect(message).toContain('"opengateway"')
    expect(message).toContain("opengateway/deepseek/deepseek-v4-pro")
    expect(message).toContain(ALLOWED_PROVIDERS_SETTING)
    expect(ALLOWED_PROVIDERS_SETTING).toBe("task.allowedProviders")
  })
})
