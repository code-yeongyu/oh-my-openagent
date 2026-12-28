import { afterEach, describe, expect, test } from "bun:test"

import type { OhMyOpenCodeConfig } from "../../config"
import { recordSessionLink, resetDelegatedSessionLinksForTesting } from "../../shared/delegated-session-links"
import { setAllowedProvidersReader } from "../../shared/delegation-allowed-providers"
import { SessionCategoryRegistry } from "../../shared/session-category-registry"
import { getFallbackModelsForSession } from "./fallback-models"

// omo#10378: a delegated child's runtime fallback is chosen among the providers task.allowedProviders lists now.
afterEach(() => {
  resetDelegatedSessionLinksForTesting()
  setAllowedProvidersReader(() => undefined)
  SessionCategoryRegistry.clear()
})

const config = {
  categories: { work: { fallback_models: ["opengateway/deepseek/deepseek-v4-pro", "opencodex/glm-5.3"] } },
}
const ALL = ["opengateway/deepseek/deepseek-v4-pro", "opencodex/glm-5.3"]

function fallbacksOf(sessionID: string): string[] {
  SessionCategoryRegistry.register(sessionID, "work")
  return getFallbackModelsForSession(sessionID, undefined, config as OhMyOpenCodeConfig)
}

describe("runtime fallback models under task.allowedProviders", () => {
  test("#given a delegated child #when its fallbacks are read under an allowlist #then only listed providers remain", () => {
    recordSessionLink({ id: "ses_child", parentID: "ses_parent" })
    setAllowedProvidersReader(() => ["opencodex"])
    expect(fallbacksOf("ses_child")).toEqual(["opencodex/glm-5.3"])
  })

  test("#given no allowlist, or a session nothing delegated #when fallbacks are read #then they are unchanged", () => {
    recordSessionLink({ id: "ses_child", parentID: "ses_parent" })
    recordSessionLink({ id: "ses_root" })
    expect(fallbacksOf("ses_child")).toEqual(ALL)
    setAllowedProvidersReader(() => ["opencodex"])
    expect(fallbacksOf("ses_root")).toEqual(ALL)
  })
})
