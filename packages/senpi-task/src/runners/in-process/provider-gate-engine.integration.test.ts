import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import { createChildResourceLoader } from "./child-loader"
import { defaultCreateChildSession } from "./create-child-session"

// omo#10378 F2: the in-process child's provider gate, driven through the engine's own runner. The provider is senpi's
// real Chat Completions adapter; only the network is stubbed, and each request that reaches it is counted. On an engine
// that sends a request after a handler throws (senpi < code-yeongyu/senpi#8465) the gate must still keep it from leaving.

const roots: string[] = []
const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  while (roots.length > 0) rmSync(roots.pop() ?? "", { recursive: true, force: true })
})

const STREAM =
  'data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}]}\n\n' +
  'data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

function stubProvider(): string[] {
  const sent: string[] = []
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input)
      if (!url.includes("faux.gate.test")) return new Response("{}", { status: 404 })
      sent.push(url)
      return new Response(STREAM, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
    { preconnect: realFetch.preconnect },
  )
  return sent
}

async function childSession(allowedProviders: readonly string[]) {
  const root = mkdtempSync(join(tmpdir(), "omo-provider-gate-engine-"))
  roots.push(root)
  const cwd = join(root, "work")
  const agentDir = join(root, "agent")
  mkdirSync(cwd, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ retry: { enabled: false }, defaultThinkingLevel: "off" }),
  )
  const senpi = await loadSenpiBarrel()
  const modelRuntime = await senpi.ModelRuntime.create({
    credentials: senpi.AuthStorage.inMemory(),
    modelsPath: join(agentDir, "models.json"),
  })
  modelRuntime.registerProvider("faux", {
    baseUrl: "http://faux.gate.test/v1",
    apiKey: "test-key",
    api: "openai-completions",
    models: [
      {
        id: "m",
        name: "faux",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4_096,
      },
    ],
  })
  const settingsManager = senpi.SettingsManager.inMemory()
  const resourceLoader = createChildResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    allowedProviders: () => allowedProviders,
  })
  const model = modelRuntime.getModel("faux", "m")
  if (model === undefined) throw new Error("faux model missing")
  return await defaultCreateChildSession({
    cwd,
    agentDir,
    sessionManager: senpi.SessionManager.inMemory(),
    resourceLoader,
    settingsManager,
    modelRuntime,
    model,
  })
}

describe("in-process child provider gate through the engine runner", () => {
  test("#given task.allowedProviders without the child's provider #when the child prompts #then no provider request is sent", async () => {
    // given
    const sent = stubProvider()
    const session = await childSession(["other"])

    // when
    await session.prompt("hello")
    session.dispose()

    // then
    expect(sent).toEqual([])
  })

  test("#given task.allowedProviders with the child's provider #when the child prompts #then the request is sent", async () => {
    // given
    const sent = stubProvider()
    const session = await childSession(["faux"])

    // when
    await session.prompt("hello")
    session.dispose()

    // then
    expect(sent).toHaveLength(1)
  })
})
