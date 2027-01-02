import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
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

type Call = readonly [tool: "read" | "grep", params: Readonly<Record<string, unknown>>]
const read = (path: string): Call => ["read", { path }]
const grep = (path: string): Call => ["grep", { pattern: "content", path }]

/** The sidecar's own tools in a real child of a live parent; only the model's replies are scripted. */
async function answersTo(settings: Record<string, unknown>, calls: readonly Call[]): Promise<readonly string[]> {
  const senpi = await import("@code-yeongyu/senpi")
  const root = mkdtempSync(join(tmpdir(), "omo-sidecar-permission-"))
  roots.push(root)
  const agentDir = join(root, "agent")
  const cwd = join(root, "work")
  for (const directory of [agentDir, cwd]) mkdirSync(directory)
  for (const file of ["private.txt", "open.txt"]) writeFileSync(join(cwd, file), `content of ${file}`)
  if (process.platform !== "win32") symlinkSync(join(cwd, "private.txt"), join(cwd, "alias.txt"))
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
        const call = calls[turn++]
        if (call === undefined) return streamMessage(assistant("scripted", "stop", "done", undefined, PROVIDER))
        const reply = assistant("scripted", "toolUse", "", undefined, PROVIDER)
        return streamMessage({
          ...reply,
          content: [{ type: "toolCall", id: `call-${turn}`, name: call[0], arguments: call[1] }],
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
  const calls = [read("private.txt"), read("open.txt")]

  const [refused, answered] = await answersTo({ permission: { read: { "private.txt": "deny" } } }, calls)
  const [free] = await answersTo({}, calls)

  expect(refused).not.toContain("content of private.txt")
  expect(answered).toContain("content of open.txt")
  expect(free).toContain("content of private.txt")
})

test.skipIf(process.platform === "win32")(
  "#given a read rule and a link to that file #when the sidecar reads or searches the link #then the rule holds for where it leads",
  async () => {
    const calls = [read("alias.txt"), grep("alias.txt")]

    const refused = await answersTo({ permission: { read: { "private.txt": "deny" } } }, calls)
    const [free] = await answersTo({}, calls)

    expect(refused).toHaveLength(2)
    expect(refused.join("\n")).not.toContain("content of private.txt")
    expect(free).toContain("content of private.txt")
  },
)

test("#given a read rule in the user's settings #when the sidecar searches #then that file's lines are left out, as in senpi's own grep", async () => {
  const calls = [grep("."), grep("private.txt")]

  const [all, named] = await answersTo({ permission: { read: { "private.txt": "deny" } } }, calls)
  const [free] = await answersTo({}, calls)

  expect(all).toContain("content of open.txt")
  expect(all).not.toContain("content of private.txt")
  expect(named).not.toContain("content of private.txt")
  expect(free).toContain("content of private.txt")
})

test("#given a grep rule in the user's settings #when the sidecar searches #then the engine refuses it and still lets it read", async () => {
  const calls = [grep("private.txt"), read("open.txt")]

  const [refused, answered] = await answersTo({ permission: { grep: "deny" } }, calls)
  const [free] = await answersTo({}, calls)

  expect(refused).not.toContain("content of private.txt")
  expect(answered).toContain("content of open.txt")
  expect(free).toContain("content of private.txt")
})
