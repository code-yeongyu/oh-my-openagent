import { onTestFinished } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TSchema } from "typebox"
import type { AgentSessionEvent, ToolDefinition } from "@code-yeongyu/senpi"
import { assistant, streamMessage } from "../../../runners/__fixtures__/in-process-fallback-session"
import { loadSenpiBarrel } from "../../../lazy/senpi-barrel"

export async function engineSession<Params extends TSchema, Details>(
  tool: ToolDefinition<Params, Details>,
  args: Record<string, unknown>,
  evalCode?: string,
) {
  const senpi = await loadSenpiBarrel()
  const cwd = mkdtempSync(join(tmpdir(), "task-error-engine-"))
  const agentDir = join(cwd, "agent")
  const modelRuntime = senpi.ModelRuntime.createSync({ agentDir, allowModelNetwork: false, refreshOnCreate: false })
  const modelRegistry = new senpi.ModelRegistry(modelRuntime)
  const provider = `task-error-${crypto.randomUUID()}`
  const modelInputs: unknown[] = []
  let calls = 0
  Reflect.apply(modelRegistry.registerProvider, modelRegistry, [
    provider,
    {
      api: "openai-completions",
      baseUrl: "file://task-error-test",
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
      streamSimple(_model: unknown, context: { messages: unknown[] }) {
        modelInputs.push(structuredClone(context.messages))
        const message = assistant("scripted", calls++ === 0 ? "toolUse" : "stop", "", undefined, provider)
        return streamMessage({
          ...message,
          content:
            calls === 1
              ? [
                  {
                    type: "toolCall",
                    id: "call-task-error",
                    name: evalCode === undefined ? tool.name : "eval",
                    arguments:
                      evalCode === undefined
                        ? args
                        : { language: "js", summary: "Inspect task failure", code: evalCode },
                  },
                ]
              : [{ type: "text", text: "done" }],
        })
      },
    },
  ])
  const hooks: unknown[] = []
  const settingsManager = senpi.SettingsManager.inMemory({
    enabledBuiltinExtensions: evalCode === undefined ? [] : ["codemode"],
    defaultProjectTrust: "always",
  })
  const resourceLoader = new senpi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    noThemes: true,
    extensionFactories: [
      (pi) => {
        pi.registerTool(tool)
        pi.on("tool_result", (event) => {
          hooks.push(structuredClone(event))
        })
      },
    ],
  })
  await resourceLoader.reload()
  const sessionManager = senpi.SessionManager.create(cwd, join(cwd, "sessions"))
  const { session } = await senpi.createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    sessionManager,
    resourceLoader,
    modelRuntime,
    modelRegistry,
    model: modelRegistry.find(provider, "scripted"),
    tools: evalCode === undefined ? [tool.name] : [tool.name, "eval"],
    autoTitleSessions: false,
  })
  onTestFinished(async () => {
    session.dispose()
    await session.whenToolChildClosed()
    rmSync(cwd, { recursive: true, force: true })
  })
  await session.bindExtensions({ mode: "print" })
  const events: AgentSessionEvent[] = []
  session.subscribe((event) => {
    events.push(event)
  })
  await session.prompt("Run the fixture tool once, then report its result.")
  const file = sessionManager.getSessionFile()
  if (file === undefined) throw new Error("missing persisted session")
  const entries = await senpi.SessionManager.open(file).getEntries()
  const messages = entries.flatMap((entry) =>
    entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
  )
  return { session, events, hooks, messages, modelInputs, calls }
}
