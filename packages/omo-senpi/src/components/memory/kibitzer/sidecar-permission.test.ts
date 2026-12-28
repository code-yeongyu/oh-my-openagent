import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { InProcessRunner } from "@oh-my-opencode/senpi-task"

import {
  assistant,
  streamMessage,
} from "../../../../../senpi-task/src/runners/__fixtures__/in-process-fallback-session"
import { buildKibitzerSidecarSpec } from "./sidecar-model"
import { harness, memoryRepo } from "./tools/test-support"

const PROVIDER = "sidecar-permission-test"
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** The sidecar's own tools in a real child of a live parent; only the model's replies are scripted. */
async function readsOf(settings: Record<string, unknown>, files: readonly string[]): Promise<readonly string[]> {
  const senpi = await import("@code-yeongyu/senpi")
  const root = mkdtempSync(join(tmpdir(), "omo-sidecar-permission-"))
  roots.push(root)
  const agentDir = join(root, "agent")
  const cwd = join(root, "work")
  for (const directory of [agentDir, cwd]) mkdirSync(directory)
  for (const file of files) writeFileSync(join(cwd, file), `content of ${file}`)
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings))

  let turn = 0
  let answers: readonly string[] = []
  const modelRuntime = senpi.ModelRuntime.createSync({ agentDir, allowModelNetwork: false, refreshOnCreate: false })
  const modelRegistry = new senpi.ModelRegistry(modelRuntime)
  Reflect.apply(modelRegistry.registerProvider, modelRegistry, [
    PROVIDER,
    {
      api: "openai-completions",
      baseUrl: "file://sidecar-permission-test",
      apiKey: "test-key",
      models: [
        {
          id: "scripted",
          name: "scripted",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 4096,
        },
      ],
      streamSimple(_model: unknown, context: { readonly messages: readonly { readonly role: string }[] }) {
        answers = context.messages
          .filter((message) => message.role === "toolResult")
          .map((message) => JSON.stringify(message))
        const file = files[turn++]
        if (file === undefined) return streamMessage(assistant("scripted", "stop", "done", undefined, PROVIDER))
        const reply = assistant("scripted", "toolUse", "", undefined, PROVIDER)
        return streamMessage({
          ...reply,
          content: [{ type: "toolCall", id: `call-${turn}`, name: "read", arguments: { path: file } }],
        })
      },
    },
  ])
  const model = modelRegistry.find(PROVIDER, "scripted")
  if (model === undefined) throw new Error("the scripted model is missing")

  // Without a live parent the engine refuses every call, and a refusal would prove nothing.
  const sessionManager = senpi.SessionManager.inMemory(cwd)
  const { session: parent } = await senpi.createAgentSession({
    cwd,
    agentDir,
    sessionManager,
    modelRuntime,
    modelRegistry,
    model,
  })
  const handle = await new InProcessRunner().start({
    ...buildKibitzerSidecarSpec({
      sessionId: sessionManager.getSessionId(),
      generation: 1,
      cwd,
      sessionDir: join(root, "sidecar"),
      agentDir,
      modelRegistry,
      model,
      chain: {},
      systemPrompt: "Read the files.",
      tools: harness({ workspaceRoot: cwd, repo: await memoryRepo() }).tools,
      prompt: "go",
    }),
    modelRuntime,
  })
  try {
    await handle.waitForIdle()
  } finally {
    await handle.dispose()
    parent.dispose()
    await parent.whenToolChildClosed()
  }
  return answers
}

test("#given a read rule in the user's settings #when the sidecar reads #then the engine refuses that file and answers the other", async () => {
  const files = ["private.txt", "open.txt"]

  const [refused, answered] = await readsOf({ permission: { read: { "private.txt": "deny" } } }, files)
  const [free] = await readsOf({}, files)

  expect(refused).not.toContain("content of private.txt")
  expect(answered).toContain("content of open.txt")
  expect(free).toContain("content of private.txt")
})
