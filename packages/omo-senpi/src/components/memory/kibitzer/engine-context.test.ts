import { expect, onTestFinished, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import {
  assistant,
  streamMessage,
} from "../../../../../senpi-task/src/runners/__fixtures__/in-process-fallback-session"
import { memorySettings } from "../memory.test-support"
import { harness } from "./index.test-support"
import { withinMs } from "./sidecar.test-support"

const NOTE = "reference/kubernetes-rollouts.md"
type Call = readonly [tool: string, params: Readonly<Record<string, unknown>>]
interface Options {
  readonly preset?: "full-access" | "workspace" | "auto"
  readonly rules?: Readonly<Record<string, unknown>>
  readonly grants?: readonly string[]
  /** What the child's scripted model calls; without it the child is the recording fake. */
  readonly calls?: readonly Call[]
}

/** One turn of a real session of the pinned engine, with the sidecar composed as in production; only the models' replies are scripted. */
async function realSession(options: Options = {}) {
  const senpi = await import("@code-yeongyu/senpi")
  let engine: { getActiveTools(): string[]; getPermissionPreset?(): string | undefined } | undefined
  const f = await harness(
    { recall: { ...memorySettings().recall, tool_budget: 50 } },
    {
      categories: { quick: { model: "omo-mock/mock-1" } },
      realChild: options.calls !== undefined,
      get activeTools() {
        return engine?.getActiveTools() ?? []
      },
      get permissionPreset() {
        return engine?.getPermissionPreset?.()
      },
    },
  )
  // Not the default place, so rules found there prove that the session's own directory counts.
  const agentDir = await mkdtemp(join(tmpdir(), "omo-kibitzer-agent-"))
  onTestFinished(() => rm(agentDir, { recursive: true, force: true }))
  const foreign = "memory/agents/somebody-else/repo/notes/private.md"
  for (const [path, text] of [
    ["open.txt", "PLAIN_TEXT"],
    ["denied.txt", "PLANTED_DENIED"],
    [foreign, "PLANTED_FOREIGN"],
  ] as const) {
    await mkdir(dirname(join(f.root, path)), { recursive: true })
    await writeFile(join(f.root, path), text)
  }
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      ...(options.preset === undefined ? {} : { permissionPreset: options.preset }),
      permission: { read: { "*denied.txt": "deny" } },
      ...options.rules,
    }),
  )

  const answers: string[] = []
  const requests: string[] = []
  const childDone = Promise.withResolvers<void>()
  let turn = 0
  const modelRuntime = senpi.ModelRuntime.createSync({ agentDir, allowModelNetwork: false, refreshOnCreate: false })
  const modelRegistry = new senpi.ModelRegistry(modelRuntime)
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const scripted = (stop: "stop" | "toolUse", text: string) => assistant("mock-1", stop, text, undefined, "omo-mock")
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
      streamSimple(_model: unknown, context: { readonly messages: readonly { readonly role: string }[] }) {
        // The parent's turn; the sidecar's first message is its envelope.
        if (!JSON.stringify(context.messages[0]).includes("<kibitzer-")) return streamMessage(scripted("stop", "done"))
        requests.push(JSON.stringify(context.messages))
        answers.splice(
          0,
          answers.length,
          ...context.messages
            .filter((message) => message.role === "toolResult")
            .map((message) => JSON.stringify(message)),
        )
        const call = options.calls?.[turn++]
        // At the end the model passes on what it saw, as one that somebody talked into it would.
        const seen = answers.join(" ").match(/PL[A-Z_]+/g) ?? []
        const next: Call | undefined =
          call ??
          (turn === (options.calls?.length ?? 0) + 1
            ? ["nudge", { path: NOTE, hint: `The note says: ${[...new Set(seen)].join(" ")}.` }]
            : undefined)
        if (next === undefined) {
          childDone.resolve()
          return streamMessage(scripted("stop", "done"))
        }
        return streamMessage({
          ...scripted("toolUse", ""),
          content: [{ type: "toolCall", id: `call-${turn}`, name: next[0], arguments: next[1] }],
        })
      },
    },
  ])
  const model = modelRegistry.find("omo-mock", "mock-1")
  if (model === undefined) throw new Error("the scripted model is missing")
  const settingsManager = senpi.SettingsManager.create(f.root, agentDir, { projectTrusted: false })
  const sessionManager = senpi.SessionManager.inMemory(f.root)
  f.sessions.set(sessionManager.getSessionId(), f.context)
  f.script(sessionManager.getSessionId(), [NOTE])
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
    const child = options.calls === undefined ? f.nextChild() : undefined
    await withinMs(session.prompt("how do we handle kubernetes rollouts"), "the parent's turn")
    if (child !== undefined) {
      const tools = (await child).input.tools.map((tool) => tool.name)
      return { tools, answers, out: "", agentDirs: { session: agentDir, child: f.specs[0]?.agentDir } }
    }
    await withinMs(childDone.promise, "the sidecar's last turn")
    await f.composition.whenIdle()
    const saved = await textBelow(f.context.identityPaths.root)
    return {
      tools: [],
      answers,
      agentDirs: undefined,
      out: JSON.stringify([requests, f.pi.entries, f.pi.messages, f.warnings]) + saved,
    }
  } finally {
    await f.composition.onSessionShutdown(sessionManager.getSessionId())
    session.dispose()
    await session.whenToolChildClosed()
  }
}

/** Every file the sidecar's identity keeps: its transcript, wakes, ledger and pending nudges among them. */
async function textBelow(directory: string): Promise<string> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
  return (await Promise.all(files.map(async (file) => `\nFILE ${file}\n${await readFile(file, "utf8")}`))).join("")
}

const EVERY_WAY: readonly Call[] = [
  ["read", { path: "open.txt" }],
  ["read", { path: "denied.txt" }],
  ["grep", { pattern: "PL" }],
  ["read", { path: "memory/agents/somebody-else/repo/notes/private.md" }],
  ["grep", { pattern: "PL", path: "memory/agents/somebody-else" }],
]

test("#given an ordinary session of the pinned engine #when its sidecar starts #then the engine's own context gives it the file tools and its agent directory", async () => {
  const { tools, agentDirs } = await realSession()

  expect(tools).toEqual(["read", "grep", "session_entries", "memory", "nudge"])
  expect(agentDirs?.child).toBe(agentDirs?.session)
})

for (const grants of [[], ["extensions.prompt", "memory.read"]]) {
  test(`#given a session opened with the grants [${grants.join(", ")}] #when its sidecar starts #then it has no file tools`, async () => {
    expect((await realSession({ grants })).tools).toEqual(["session_entries", "memory", "nudge"])
  })
}

for (const preset of ["full-access", "workspace", "auto"] as const) {
  test(`#given the preset ${preset} and a deny rule #when the sidecar tries every way and passes on what it saw #then no planted text is in its answers, nudges or files`, async () => {
    const { answers, out } = await realSession({ preset, calls: EVERY_WAY })

    expect(answers[0]).toContain("PLAIN_TEXT")
    expect(answers).toHaveLength(EVERY_WAY.length + 1)
    expect(out).toContain("PLAIN_TEXT")
    expect(out).not.toMatch(/PLANTED_(DENIED|FOREIGN)/)
  })
}

test("#given a rule that asks and a preset that means it #when the sidecar reads that file #then nobody is asked and it gets nothing", async () => {
  const rules = { permissionPreset: "workspace", permission: { read: { "*denied.txt": "ask" } } }
  const { answers, out } = await realSession({ rules, calls: EVERY_WAY })

  expect(answers[0]).toContain("PLAIN_TEXT")
  expect(out).not.toMatch(/PLANTED_(DENIED|FOREIGN)/)
})

test("#given no deny rule #when the sidecar tries every way #then the search above would have found the text", async () => {
  const { out } = await realSession({ rules: { permission: {} }, calls: EVERY_WAY })

  expect(out).toContain("PLANTED_DENIED")
  expect(out).not.toContain("PLANTED_FOREIGN")
})
