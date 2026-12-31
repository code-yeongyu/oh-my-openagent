import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import {
  cleanupIsolationProjects,
  isolatedSpec,
  makeIsolationManager,
  tempGitRepo,
} from "../../manager/__fixtures__/isolation-fakes"
import { createInProcessManagedRunner, type ContextFileAccess } from "../../manager/runner"
import { InProcessRunner } from "../in-process"

// #18158: a task child reads the instruction files a session started in the same folder reads. The manager, the
// isolation clone, the runner and the engine's prompt are real; only the provider's network is stubbed, and the
// assertions read the request that would have left.

const GLOBAL = "HERON-05"
const PARENT = "KESTREL-41"
const REPO = "MARLIN-88"
const PACKAGE = "OSPREY-17"
const ALL = [GLOBAL, PARENT, REPO, PACKAGE]

const STREAM =
  'data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}]}\n\n' +
  'data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

const realFetch = globalThis.fetch
afterEach(async () => {
  globalThis.fetch = realFetch
  await cleanupIsolationProjects()
})

function stubProvider(): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>()
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input)
      if (!url.includes("faux.context.test")) return new Response("{}", { status: 404 })
      resolve(input instanceof Request ? await input.text() : String(init?.body))
      return new Response(STREAM, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
    { preconnect: realFetch.preconnect },
  )
  return promise
}

async function codewordCountsInFirstRequest(options: {
  readonly from: "repo" | "pkg"
  readonly isolated: boolean
  readonly settings?: (root: string) => Record<string, unknown>
  readonly access?: ContextFileAccess
}): Promise<Record<string, number>> {
  const fixture = tempGitRepo()
  const agentDir = join(fixture.root, "agent")
  const pkg = join(fixture.repoRoot, "pkg")
  mkdirSync(agentDir, { recursive: true })
  if (options.from === "pkg") {
    mkdirSync(pkg)
    writeFileSync(join(pkg, "AGENTS.md"), `The package codeword is ${PACKAGE}.\n`)
  }
  writeFileSync(join(agentDir, "AGENTS.md"), `The global codeword is ${GLOBAL}.\n`)
  writeFileSync(join(fixture.root, "AGENTS.md"), `The parent codeword is ${PARENT}.\n`)
  writeFileSync(join(fixture.repoRoot, "AGENTS.md"), `The repo codeword is ${REPO}.\n`)
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ retry: { enabled: false }, ...options.settings?.(fixture.root) }),
  )

  const senpi = await loadSenpiBarrel()
  const modelRuntime = await senpi.ModelRuntime.create({
    credentials: senpi.AuthStorage.inMemory(),
    modelsPath: join(agentDir, "models.json"),
  })
  modelRuntime.registerProvider("faux", {
    baseUrl: "http://faux.context.test/v1",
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
  const model = modelRuntime.getModel("faux", "m")
  if (model === undefined) throw new Error("faux model missing")

  const request = stubProvider()
  const { manager } = makeIsolationManager({
    fixture,
    cwd: options.from === "pkg" ? pkg : fixture.repoRoot,
    planner: () => ({ kind: "resolved", plan: { model: "faux/m", category: "quick" } }),
    runner: createInProcessManagedRunner(
      new InProcessRunner(),
      () => ({ agentDir, projectTrusted: false, modelRuntime, model }),
      () => options.access ?? "read",
    ),
  })
  const started = await manager.start(isolatedSpec({ isolated: options.isolated, apply: false }))
  if (started.kind !== "started") throw new Error(`child did not start: ${JSON.stringify(started)}`)
  const ended = manager.waitFor(started.task_id)
  const body = await Promise.race([
    request,
    ended.then((record) => {
      throw new Error(`child ended before its first request: ${record.status} ${record.error_message ?? ""}`)
    }),
  ])
  await ended
  return Object.fromEntries(ALL.map((word) => [word, body.split(word).length - 1]))
}

describe("#given instruction files in the global folder, above the repository, at its root and in a package", () => {
  for (const isolated of [false, true]) {
    test(`#when a child starts from the package with isolated ${isolated} #then it reads each of them once`, async () => {
      expect(await codewordCountsInFirstRequest({ from: "pkg", isolated })).toEqual({
        [GLOBAL]: 1,
        [PARENT]: 1,
        [REPO]: 1,
        [PACKAGE]: 1,
      })
    })

    test(`#when a child starts from the repository root with isolated ${isolated} #then it reads each file above it once`, async () => {
      expect(await codewordCountsInFirstRequest({ from: "repo", isolated })).toEqual({
        [GLOBAL]: 1,
        [PARENT]: 1,
        [REPO]: 1,
        [PACKAGE]: 0,
      })
    })

    test(`#when the parent session is denied context files with isolated ${isolated} #then its child reads none`, async () => {
      expect(await codewordCountsInFirstRequest({ from: "pkg", isolated, access: "denied" })).toEqual({
        [GLOBAL]: 0,
        [PARENT]: 0,
        [REPO]: 0,
        [PACKAGE]: 0,
      })
    })

    test(`#when contextFiles.stopAt names the repository with isolated ${isolated} #then nothing above it is read`, async () => {
      const settings = (root: string) => ({ contextFiles: { stopAt: join(root, "repo") } })
      expect(await codewordCountsInFirstRequest({ from: "pkg", isolated, settings })).toEqual({
        [GLOBAL]: 1,
        [PARENT]: 0,
        [REPO]: 1,
        [PACKAGE]: 1,
      })
    })
  }
})
