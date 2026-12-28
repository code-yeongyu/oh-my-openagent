import { expect, test } from "bun:test"
import { join } from "node:path"

import {
  assistant,
  streamMessage,
} from "../../../../../senpi-task/src/runners/__fixtures__/in-process-fallback-session"
import { harness } from "./index.test-support"
import { withinMs } from "./sidecar.test-support"

/** The tools a sidecar starts with when a real session of the pinned engine, not a fixture, describes itself. */
async function toolsInRealSession(options: { readonly grants?: readonly string[] } = {}): Promise<readonly string[]> {
  const senpi = await import("@code-yeongyu/senpi")
  let engine: { getActiveTools(): string[]; getPermissionPreset?(): string | undefined } | undefined
  const f = await harness(
    {},
    {
      categories: { quick: { model: "omo-mock/mock-1" } },
      get activeTools() {
        return engine?.getActiveTools() ?? []
      },
      get permissionPreset() {
        return engine?.getPermissionPreset?.()
      },
    },
  )
  const agentDir = join(f.root, "agent")
  const modelRuntime = senpi.ModelRuntime.createSync({ agentDir, allowModelNetwork: false, refreshOnCreate: false })
  const modelRegistry = new senpi.ModelRegistry(modelRuntime)
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  Reflect.apply(modelRegistry.registerProvider, modelRegistry, [
    "omo-mock",
    {
      api: "openai-completions",
      baseUrl: "file://engine-context-test",
      apiKey: "test-key",
      models: [
        {
          id: "mock-1",
          name: "mock-1",
          reasoning: false,
          input: ["text"],
          cost,
          contextWindow: 200_000,
          maxTokens: 4096,
        },
      ],
      streamSimple: () => streamMessage(assistant("mock-1", "stop", "done", undefined, "omo-mock")),
    },
  ])
  const model = modelRegistry.find("omo-mock", "mock-1")
  if (model === undefined) throw new Error("the scripted model is missing")
  const settingsManager = senpi.SettingsManager.inMemory({})
  const sessionManager = senpi.SessionManager.inMemory(f.root)
  f.sessions.set(sessionManager.getSessionId(), f.context)
  f.script(sessionManager.getSessionId(), ["reference/kubernetes-rollouts.md"])
  const resourceLoader = new senpi.DefaultResourceLoader({
    cwd: f.root,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        engine = pi
        pi.on("before_agent_start", async (event, ctx) => {
          await f.pi.dispatch("before_agent_start", event, ctx)
        })
      },
    ],
  })
  await resourceLoader.reload()
  const { session } = await senpi.createAgentSession({
    cwd: f.root,
    agentDir,
    settingsManager,
    sessionManager,
    resourceLoader,
    modelRuntime,
    modelRegistry,
    model,
    ...(options.grants === undefined ? {} : { grants: options.grants }),
  })
  await session.bindExtensions({ mode: "print" })
  try {
    const child = f.nextChild()
    await withinMs(session.prompt("how do we handle kubernetes rollouts"), "the parent's turn")
    return (await child).input.tools.map((tool) => tool.name)
  } finally {
    session.dispose()
    await session.whenToolChildClosed()
  }
}

test("#given an ordinary session of the pinned engine #when its sidecar starts #then the engine's own context gives it the file tools", async () => {
  expect(await toolsInRealSession()).toEqual(["read", "grep", "session_entries", "memory", "nudge"])
})

test("#given a session its opener put a policy on #when its sidecar starts #then the engine says so and it has no file tools", async () => {
  expect(await toolsInRealSession({ grants: ["extensions.prompt", "memory.read"] })).toEqual([
    "session_entries",
    "memory",
    "nudge",
  ])
})
