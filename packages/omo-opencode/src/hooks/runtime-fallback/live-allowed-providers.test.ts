import { afterEach, describe, expect, test } from "bun:test"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../../config"
import {
  clearAllDelegatedChildSessionBootstrap,
  registerDelegatedChildSessionBootstrap,
} from "../../shared/delegated-child-session-bootstrap"
import { SessionCategoryRegistry } from "../../shared/session-category-registry"
import { releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"
import { subagentSessions } from "../../features/claude-code-session-state"
import { createAutoRetryHelpers } from "./auto-retry"
import { getFallbackModelsForSession } from "./fallback-models"
import { createRuntimeFallbackHook } from "./hook"
import type { HookDeps, RuntimeFallbackPluginInput } from "./types"

// omo#10378 security contract: runtime fallback reads task.allowedProviders at use time. A hook built while the
// allowlist was unset must not move a delegated child onto a provider the allowlist excludes after an edit.

afterEach(() => {
  clearAllDelegatedChildSessionBootstrap()
  for (const sessionID of childSessions.splice(0)) subagentSessions.delete(sessionID)
  SessionCategoryRegistry.clear()
  releaseAllPromptAsyncReservationsForTesting()
})

const startupConfig: OhMyOpenCodeConfig = {
  categories: { work: { fallback_models: ["opengateway/glm-5.3", "opencodex/glm-5.4"] } },
} as OhMyOpenCodeConfig

const userTurn = { data: [{ info: { role: "user" }, parts: [{ type: "text", text: "continue" }] }] }

function pluginInput(
  promptModels: string[],
  messages: () => Promise<typeof userTurn> = async () => userTurn,
): RuntimeFallbackPluginInput {
  return unsafeTestValue<RuntimeFallbackPluginInput>({
    client: {
      tui: { showToast: async () => ({}) },
      session: {
        messages,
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

const childSessions: string[] = []

function delegatedChild(sessionID: string): void {
  childSessions.push(sessionID)
  subagentSessions.add(sessionID)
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
    const deps = dispatcherDeps(pluginInput(promptModels), () => allowedProviders)
    const sessionID = "ses_child_deferred"
    delegatedChild(sessionID)
    const helpers = createAutoRetryHelpers(deps)

    allowedProviders = ["opencodex"]
    const outcome = await helpers.autoRetryWithFallback(sessionID, "opengateway/glm-5.3", undefined, "session.error")

    expect(outcome).toMatchObject({ accepted: false, status: "invalid-model" })
    expect(promptModels).toEqual([])
  })

  test("#given a child whose bootstrap was cleared after its first prompt #when it retries under the allowlist #then the dropped provider is neither offered nor dispatched", async () => {
    const promptModels: string[] = []
    const sessionID = "ses_child_persisted"
    SessionCategoryRegistry.register(sessionID, "work")
    childSessions.push(sessionID)
    subagentSessions.add(sessionID)
    const deps = dispatcherDeps(pluginInput(promptModels), () => ["opencodex"])

    const offered = getFallbackModelsForSession(sessionID, undefined, startupConfig, ["opencodex"])
    const outcome = await createAutoRetryHelpers(deps).autoRetryWithFallback(
      sessionID,
      "opengateway/glm-5.3",
      undefined,
      "session.error",
    )

    expect(offered).toEqual(["opencodex/glm-5.4"])
    expect(outcome).toMatchObject({ accepted: false, status: "invalid-model" })
    expect(promptModels).toEqual([])
  })

  test("#given a retry already past the first check #when the allowlist narrows while its messages load #then no forbidden prompt leaves", async () => {
    const promptModels: string[] = []
    let allowedProviders: readonly string[] | undefined
    let releaseMessages: () => void = () => {}
    let markMessagesRequested: () => void = () => {}
    const messagesRequested = new Promise<void>((resolve) => {
      markMessagesRequested = resolve
    })
    let firstRead = true
    const messages = async () => {
      if (!firstRead) return userTurn
      firstRead = false
      markMessagesRequested()
      return new Promise<typeof userTurn>((resolve) => {
        releaseMessages = () => resolve(userTurn)
      })
    }
    const deps = dispatcherDeps(pluginInput(promptModels, messages), () => allowedProviders)
    const sessionID = "ses_child_waiting"
    delegatedChild(sessionID)
    const helpers = createAutoRetryHelpers(deps)

    const dispatch = helpers.autoRetryWithFallback(sessionID, "opengateway/glm-5.3", undefined, "session.error")
    await withTimeout(messagesRequested, "session.messages was never requested")
    allowedProviders = ["opencodex"]
    releaseMessages()
    const outcome = await withTimeout(dispatch, "the dispatch never settled")

    expect(outcome).toMatchObject({ accepted: false, status: "invalid-model" })
    expect(promptModels).toEqual([])
  })
})

function withTimeout<T>(promise: Promise<T>, failure: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`waited 5s: ${failure}`)), 5000)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function dispatcherDeps(ctx: RuntimeFallbackPluginInput, allowed: () => readonly string[] | undefined): HookDeps {
  return {
    ctx,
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
    currentAllowedProviders: allowed,
  }
}
