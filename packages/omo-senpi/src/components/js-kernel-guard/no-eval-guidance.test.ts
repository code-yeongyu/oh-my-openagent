import { expect, onTestFinished, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assistant, streamMessage } from "../../../../senpi-task/src/runners/__fixtures__/in-process-fallback-session"
import { createJsKernelGuardComponent } from "./index"

const PROVIDER = "no-eval-guidance-test"

/** The system prompt a real session of the pinned engine sends, with this component and without the given tools. */
async function sentPrompt(excludeTools: string[]): Promise<string> {
  const senpi = await import("@code-yeongyu/senpi")
  const cwd = await mkdtemp(join(tmpdir(), "omo-no-eval-"))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const agentDir = join(cwd, "agent")
  const modelRuntime = senpi.ModelRuntime.createSync({ agentDir, allowModelNetwork: false, refreshOnCreate: false })
  const modelRegistry = new senpi.ModelRegistry(modelRuntime)
  let sent = ""
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  Reflect.apply(modelRegistry.registerProvider, modelRegistry, [
    PROVIDER,
    {
      api: "openai-completions",
      baseUrl: "file://no-eval-guidance-test",
      apiKey: "test-key",
      models: [
        {
          id: "scripted",
          name: "scripted",
          reasoning: false,
          input: ["text"],
          cost,
          contextWindow: 200_000,
          maxTokens: 4096,
        },
      ],
      streamSimple(
        _model: unknown,
        context: { readonly messages: readonly { readonly role: string; readonly content: unknown }[] },
      ) {
        sent = JSON.stringify(
          context.messages.filter((message) => message.role === "system").map((message) => message.content),
        )
        return streamMessage(assistant("scripted", "stop", "done", undefined, PROVIDER))
      },
    },
  ])
  const model = modelRegistry.find(PROVIDER, "scripted")
  if (model === undefined) throw new Error("the scripted model is missing")
  const settingsManager = senpi.SettingsManager.inMemory({})
  const resourceLoader = new senpi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        const logger = { info() {}, warn() {}, error() {} }
        createJsKernelGuardComponent().register(pi as never, { logger, config: { getFlag: () => undefined } })
      },
    ],
  })
  await resourceLoader.reload()
  const sessionManager = senpi.SessionManager.inMemory(cwd)
  const { session } = await senpi.createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    sessionManager,
    resourceLoader,
    modelRuntime,
    modelRegistry,
    model,
    excludeTools,
  })
  await session.bindExtensions({ mode: "print" })
  try {
    await session.prompt("go")
    return sent
  } finally {
    session.dispose()
    await session.whenToolChildClosed()
  }
}

const NAMES_THE_CELL_FORM = "tool.<name>(...)"

test("#given a session with an eval tool #when a turn starts #then its instructions stay as they are", async () => {
  const prompt = await sentPrompt([])

  expect(prompt).toContain("senpi")
  expect(prompt).not.toContain(NAMES_THE_CELL_FORM)
})

test("#given a session without an eval tool #when a turn starts #then it is told once what the cell form means there", async () => {
  const prompt = await sentPrompt(["eval"])

  expect(prompt.split(NAMES_THE_CELL_FORM)).toHaveLength(2)
})

test("#given a session that gets no cell-only tools either #when a turn starts #then nothing is added", async () => {
  expect(await sentPrompt(["eval", "js_kernel_guard"])).not.toContain(NAMES_THE_CELL_FORM)
})
