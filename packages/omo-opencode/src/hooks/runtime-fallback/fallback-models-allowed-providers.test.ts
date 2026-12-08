import { afterEach, describe, expect, test } from "bun:test"

import type { OhMyOpenCodeConfig } from "../../config"
import {
  clearAllDelegatedChildSessionBootstrap,
  registerDelegatedChildSessionBootstrap,
} from "../../shared/delegated-child-session-bootstrap"
import { SessionCategoryRegistry } from "../../shared/session-category-registry"
import { getFallbackModelsForSession } from "./fallback-models"

// omo#10378: a delegated child's runtime fallback can never move it onto a provider task.allowedProviders keeps out.
afterEach(() => {
  clearAllDelegatedChildSessionBootstrap()
  SessionCategoryRegistry.clear()
})

const config = (allowedProviders?: readonly string[]): OhMyOpenCodeConfig =>
  ({
    categories: { work: { fallback_models: ["opengateway/deepseek/deepseek-v4-pro", "opencodex/glm-5.3"] } },
    ...(allowedProviders === undefined ? {} : { task: { allowedProviders: [...allowedProviders] } }),
  }) as OhMyOpenCodeConfig

describe("runtime fallback models under task.allowedProviders", () => {
  test("#given a delegated child #when its fallbacks are read under an allowlist #then only listed providers remain", () => {
    registerDelegatedChildSessionBootstrap({ sessionID: "ses_child", promptText: "go", category: "work" })
    expect(getFallbackModelsForSession("ses_child", undefined, config(["opencodex"]))).toEqual(["opencodex/glm-5.3"])
  })

  test("#given no allowlist #when the same child's fallbacks are read #then they are unchanged", () => {
    registerDelegatedChildSessionBootstrap({ sessionID: "ses_child", promptText: "go", category: "work" })
    expect(getFallbackModelsForSession("ses_child", undefined, config())).toEqual([
      "opengateway/deepseek/deepseek-v4-pro",
      "opencodex/glm-5.3",
    ])
  })
})
