import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { tryFallbackRetry } from "../features/background-agent/fallback-retry-handler"
import type { BackgroundTask } from "../features/background-agent/types"
import { createModelFallbackHook } from "../hooks/model-fallback/hook"
import { getFallbackModelsForSession } from "../hooks/runtime-fallback/fallback-models"
import { createPluginInterface } from "../plugin-interface"
import { executeSyncContinuation } from "../tools/delegate-task/sync-continuation"
import {
  cleanupSyncSessionSideEffects,
  registerSyncSessionSideEffects,
} from "../tools/delegate-task/sync-session-lifecycle"
import { resetDelegatedSessionLinksForTesting } from "./delegated-session-links"

// omo#10378: task.allowedProviders is enforced at ONE point, OpenCode's `chat.params`, which runs before every model
// request. Each row drives a real dispatch path for a delegated child, sends the request it makes through the plugin's
// real `chat.params` (what OpenCode does next), then narrows omo.json mid-session and dispatches again.

const PARENT = "ses_parent"
const CHILD = "ses_child"
const LISTED = { providerID: "opencodex", modelID: "glm-5.3" }
const UNLISTED = { providerID: "opengateway", modelID: "glm-5.3" }

let projectDir: string

function writeAllowlist(allowedProviders: readonly string[]): void {
  mkdirSync(join(projectDir, ".omo"), { recursive: true })
  writeFileSync(
    join(projectDir, ".omo", "omo.jsonc"),
    JSON.stringify({
      task: { allowedProviders },
      agents: { "sisyphus-junior": { fallback_models: ["opengateway/glm-5.3", "opencodex/kimi-k3"] } },
    }),
  )
}

function createPlugin() {
  const client = {
    session: {
      get: async ({ path }: { path: { id: string } }) => ({
        data: { id: path.id, ...(path.id === CHILD ? { parentID: PARENT } : {}) },
      }),
    },
  }
  return createPluginInterface({
    ctx: { directory: projectDir, client },
    pluginConfig: {},
    hooks: {},
    managers: {},
    tools: {},
    firstMessageVariantGate: {
      shouldOverride: () => false,
      markApplied: () => {},
      markSessionCreated: () => {},
      clear: () => {},
    },
  } as unknown as Parameters<typeof createPluginInterface>[0])
}

type Plugin = ReturnType<typeof createPlugin>
type Model = { providerID: string; modelID: string }

/** The request OpenCode sends next for `sessionID` on `model`: it runs the plugin's chat.params first. */
async function dispatch(plugin: Plugin, sessionID: string, model: Model): Promise<"sent" | string> {
  const chatParams = plugin["chat.params"]
  if (chatParams === undefined) throw new Error("chat.params not registered")
  try {
    await chatParams(
      { sessionID, agent: "sisyphus-junior", model, provider: { id: model.providerID }, message: {} },
      { temperature: 0, topP: 1, topK: 0, maxOutputTokens: undefined, options: {} },
    )
    return "sent"
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

const executorCtx = { modelFallbackControllerAccessor: undefined }

const PATHS: ReadonlyArray<{
  readonly path: string
  readonly sends: (plugin: Plugin, requested: Model) => Promise<Model>
}> = [
  { path: "first prompt", sends: async (_plugin, requested) => requested },
  {
    path: "sync continuation by task_id after the first run finished",
    sends: async (plugin, requested) => {
      await registerSyncSessionSideEffects({
        args: { prompt: "p", description: "d", load_skills: [], run_in_background: false },
        executorCtx: {} as never,
        sessionID: CHILD,
        parentContext: { sessionID: PARENT, messageID: "m" },
        agentToUse: "sisyphus-junior",
        categoryModel: undefined,
        fallbackChain: undefined,
        systemContent: undefined,
      } as never)
      cleanupSyncSessionSideEffects(CHILD, executorCtx)
      const sent: Model[] = []
      const record = async (input: { body?: { model?: Model } }) => {
        if (input.body?.model) {
          const outcome = await dispatch(plugin, CHILD, input.body.model)
          sent.push(input.body.model)
          if (outcome !== "sent") throw new Error(outcome)
        }
        return {}
      }
      await executeSyncContinuation(
        { task_id: CHILD, prompt: "continue", description: "d", load_skills: [], run_in_background: false },
        {
          sessionID: PARENT,
          messageID: "m",
          agent: "sisyphus",
          abort: new AbortController().signal,
          callID: "c",
          metadata: async () => {},
        } as never,
        {
          client: {
            session: {
              messages: async () => ({
                data: [{ info: { id: "u1", role: "user", agent: "sisyphus-junior", model: requested } }],
              }),
              prompt: record,
              promptAsync: record,
              status: async () => ({ data: {} }),
            },
          },
        } as never,
        { sessionID: PARENT, messageID: "m", agent: "sisyphus" } as never,
        { pollSyncSession: async () => null, fetchSyncResult: async () => ({ ok: true as const, textContent: "r" }) },
      )
      const [continued] = sent
      if (continued === undefined) throw new Error("the continuation sent no request")
      return continued
    },
  },
  {
    path: "runtime fallback",
    sends: async (_plugin, requested) => {
      const offered = getFallbackModelsForSession(CHILD, "sisyphus-junior", { agents: {} } as never)
      expect(offered.some((model) => model.startsWith(`${UNLISTED.providerID}/`))).toBe(false)
      return requested
    },
  },
  {
    path: "model-fallback hook",
    sends: async (_plugin, requested) => {
      const hook = createModelFallbackHook()
      hook.setSessionFallbackChain(CHILD, [
        { providers: [UNLISTED.providerID], model: UNLISTED.modelID },
        { providers: [LISTED.providerID], model: "kimi-k3" },
      ])
      hook.setPendingModelFallback(CHILD, "sisyphus-junior", LISTED.providerID, LISTED.modelID)
      expect(hook.getNextFallback(CHILD)?.providerID).not.toBe(UNLISTED.providerID)
      return requested
    },
  },
  {
    path: "background retry",
    sends: async (_plugin, requested) => {
      const task = {
        id: "bg_1",
        sessionId: CHILD,
        status: "running",
        description: "d",
        prompt: "p",
        agent: "sisyphus-junior",
        parentSessionId: PARENT,
        parentMessageId: "m",
        model: LISTED,
        attemptCount: 0,
        fallbackChain: [{ providers: [UNLISTED.providerID], model: UNLISTED.modelID }],
      } as unknown as BackgroundTask
      const retried = await tryFallbackRetry({
        task,
        errorInfo: { name: "APIError", message: "rate limited", statusCode: 429 },
        source: "test",
        concurrencyManager: { release: () => {}, getConcurrencyKey: (key: string) => key } as never,
        client: {} as never,
        idleDeferralTimers: new Map(),
        queuesByKey: new Map(),
        processKey: () => {},
        deps: { readProviderModelsCache: () => null, readConnectedProvidersCache: () => null },
      })
      expect(retried).toBe(false)
      return requested
    },
  },
]

describe("task.allowedProviders dispatch gate", () => {
  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "omo-dispatch-gate-"))
    resetDelegatedSessionLinksForTesting()
  })
  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true })
    resetDelegatedSessionLinksForTesting()
  })

  test.each(PATHS.map((row) => [row.path, row] as const))(
    "#given a delegated child #when the %s dispatches and the allowlist then narrows mid-session #then the next dispatch obeys the live list",
    async (_path, row) => {
      // given
      writeAllowlist(["opencodex", "opengateway"])
      const plugin = createPlugin()
      expect(await dispatch(plugin, CHILD, LISTED)).toBe("sent")

      // when
      writeAllowlist(["opencodex"])
      const sentModel = await row.sends(plugin, UNLISTED).catch((error: unknown) => error)

      // then
      const outcome = sentModel instanceof Error ? sentModel.message : await dispatch(plugin, CHILD, sentModel as Model)
      expect(outcome).toContain("task.allowedProviders")
      expect(outcome).toContain('"opengateway"')
      expect(await dispatch(plugin, CHILD, LISTED)).toBe("sent")
    },
  )

  test("#given the parent session itself #when it dispatches an unlisted provider #then the allowlist does not apply", async () => {
    writeAllowlist(["opencodex"])
    const plugin = createPlugin()

    expect(await dispatch(plugin, PARENT, UNLISTED)).toBe("sent")
  })
})
