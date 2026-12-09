import { afterEach, describe, expect, test } from "bun:test"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../../config"
import {
  clearAllDelegatedChildSessionBootstrap,
  registerDelegatedChildSessionBootstrap,
} from "../../shared/delegated-child-session-bootstrap"
import { SessionCategoryRegistry } from "../../shared/session-category-registry"
import { releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"
import { createAutoRetryHelpers } from "./auto-retry"
import { createRuntimeFallbackHook } from "./hook"
import type { HookDeps, RuntimeFallbackPluginInput } from "./types"

// omo#10378 security contract: runtime fallback reads task.allowedProviders at use time. A hook built while the
// allowlist was unset must not move a delegated child onto a provider the allowlist excludes after an edit.

afterEach(() => {
  clearAllDelegatedChildSessionBootstrap()
  SessionCategoryRegistry.clear()
  releaseAllPromptAsyncReservationsForTesting()
})

const startupConfig: OhMyOpenCodeConfig = {
  categories: { work: { fallback_models: ["opengateway/glm-5.3", "opencodex/glm-5.4"] } },
} as OhMyOpenCodeConfig

function pluginInput(promptModels: string[]): RuntimeFallbackPluginInput {
  return unsafeTestValue<RuntimeFallbackPluginInput>({
    client: {
      tui: { showToast: async () => ({}) },
      session: {
        messages: async () => ({ data: [{ info: { role: "user" }, parts: [{ type: "text", text: "continue" }] }] }),
        promptAsync: async (input: { body?: { model?: { providerID: string; modelID: string } } }) => {
          const model = input.body?.model
          promptModels.push(model ? `${model.providerID}/${model.modelID}` : "<none>")
          return {}
        },
        abort: async () => ({}),
        status: async () => ({ data: {} }),
      },
    },
    directory: "/test/dir",
  })
}

const runtimeConfig = {
  enabled: true,
  retry_on_errors: [429, 500, 502, 503, 504],
  max_fallback_attempts: 3,
  cooldown_seconds: 60,
  notify_on_fallback: false,
  restore_primary_after_cooldown: false,
}

function delegatedChild(sessionID: string): void {
  SessionCategoryRegistry.register(sessionID, "work")
  registerDelegatedChildSessionBootstrap({ sessionID, promptText: "go", category: "work" })
}

describe("runtime fallback under a live task.allowedProviders", () => {
  test("#given a hook built unrestricted #when the allowlist narrows and a delegated child hits a retryable error #then the retry skips the dropped provider", async () => {
    const promptModels: string[] = []
    let allowedProviders: readonly string[] | undefined
    const hook = createRuntimeFallbackHook(pluginInput(promptModels), {
      config: runtimeConfig,
      pluginConfig: startupConfig,
      loadAllowedProviders: () => allowedProviders,
    })
    const sessionID = "ses_child_live"
    delegatedChild(sessionID)
    await hook.event({
      event: { type: "session.created", properties: { info: { id: sessionID, model: "opencodex/glm-5.3" } } },
    })

    allowedProviders = ["opencodex"]
    await hook.event({
      event: {
        type: "session.error",
        properties: { sessionID, error: { name: "APIError", data: { statusCode: 503, message: "overloaded" } } },
      },
    })

    expect(promptModels).toEqual(["opencodex/glm-5.4"])
    hook.dispose?.()
  })

  test("#given a retry chosen before the allowlist narrowed #when it is dispatched #then it is refused and no prompt is sent", async () => {
    const promptModels: string[] = []
    let allowedProviders: readonly string[] | undefined
    const deps: HookDeps = {
      ctx: pluginInput(promptModels),
      config: { ...runtimeConfig, timeout_seconds: 0, first_prompt_timeout_seconds: 0 },
      options: undefined,
      pluginConfig: startupConfig,
      sessionStates: new Map(),
      sessionLastAccess: new Map(),
      sessionRetryInFlight: new Set(),
      sessionAwaitingFallbackResult: new Set(),
      sessionFallbackTimeouts: new Map(),
      sessionStatusRetryKeys: new Map(),
      internallyAbortedSessions: new Set(),
      currentAllowedProviders: () => allowedProviders,
    }
    const sessionID = "ses_child_deferred"
    delegatedChild(sessionID)
    const helpers = createAutoRetryHelpers(deps)

    allowedProviders = ["opencodex"]
    const outcome = await helpers.autoRetryWithFallback(sessionID, "opengateway/glm-5.3", undefined, "session.error")

    expect(outcome).toMatchObject({ accepted: false, status: "invalid-model" })
    expect(promptModels).toEqual([])
  })
})
