import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { promisify } from "node:util"
import { join, resolve } from "node:path"

import {
  GitMemoryRepo,
  ReflectionReservationStore,
  TranscriptJournal,
  buildIdentityPaths,
} from "@oh-my-opencode/memory-core"
import { OmoMemorySettingsSchema, type OmoConfig } from "@oh-my-opencode/omo-config-core"
import type { SenpiModelPort } from "@oh-my-opencode/senpi-task"

import { startMockCompletionsServer } from "../../../../scripts/qa/mock-completions-server.mjs"
import type { SenpiOmoConfigResult } from "../../config-resolution"
import { CapturedCompletionApi } from "./runner.test-support"
import { SenpiSubprocessRunner } from "./runner"

const execFileAsync = promisify(execFile)
const SENPI_CLI = resolve(import.meta.dir, "../../../../../../node_modules/@code-yeongyu/senpi/dist/bundle/cli.js")
const SUPERVISOR = join(import.meta.dir, "memory-run-supervisor.ts")
const roots: string[] = []

setDefaultTimeout(120_000)

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 10 })))
})

test("#given reflection sandbox off #when the child writes the parent repo then retries in MEMORY_DIR #then only the retry merges cleanly", async () => {
  const root = await mkdtemp(join(tmpdir(), "reflection-write-guard-e2e-"))
  roots.push(root)

  const memoryRoot = join(root, "memory")
  const home = join(root, "home")
  const agentDir = join(home, ".omo", "agent")
  const project = join(root, "project")
  const xdgConfig = join(root, "xdg-config")
  const xdgData = join(root, "xdg-data")
  const xdgCache = join(root, "xdg-cache")
  await Promise.all(
    [home, agentDir, project, xdgConfig, xdgData, xdgCache].map((path) => mkdir(path, { recursive: true })),
  )

  const identity = {
    id: "agent-test",
    safeSlug: "agent-test",
    paths: buildIdentityPaths(memoryRoot, "agent-test"),
  }
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  await repo.init({
    seedFiles: [
      { relativePath: "system/base.md", content: "---\ndescription: Base\n---\nBase.\n" },
      {
        relativePath: "reference/guarded.md",
        content: "---\ndescription: Guarded\n---\nORIGINAL_PARENT_CONTENT\n",
      },
    ],
  })
  const baseSha = await repo.head()
  if (baseSha === undefined) throw new Error("expected seeded memory HEAD")

  const journal = new TranscriptJournal({ journalDir: join(identity.paths.transcripts, "conversation-a") })
  await journal.reconcile([
    { kind: "user", messageId: "user-1", text: "Remember the guarded reflection fact" },
    { kind: "assistant", messageId: "assistant-1", textBlocks: ["I will remember it"] },
  ])
  const store = new ReflectionReservationStore({
    identity,
    config: { stepCount: 1, onCompaction: true },
    getJournal: async (conversationId) => {
      if (conversationId !== "conversation-a") throw new Error(`unknown conversation: ${conversationId}`)
      return journal
    },
    createRunId: () => "run-write-guard",
  })
  const reserved = await store.evaluate("conversation-a", { kind: "settled", success: true })
  if (reserved?.status !== "active") throw new Error("expected active reflection reservation")

  const requestBodies: Array<Record<string, unknown>> = []
  const parentPath = join(identity.paths.repo, "reference/guarded.md")
  const server = startMockCompletionsServer({
    classifyRequest: undefined,
    requestLogPath: undefined,
    onRequest: (body: Record<string, unknown>) => {
      requestBodies.push(body)
    },
    steps: [
      {
        type: "tool_call",
        name: "write",
        arguments: { path: parentPath, content: "OUTSIDE_PARENT_WRITE\n" },
      },
      {
        type: "tool_call",
        name: "write",
        arguments: {
          path: "reference/guarded.md",
          content: "---\ndescription: Guarded retry\n---\nRETRIED_UNDER_MEMORY_DIR\n",
        },
      },
      { type: "text", text: "The guarded note was recorded after retrying under MEMORY_DIR." },
    ],
  })

  try {
    const providerUrl = await server.ready
    await writeFile(
      join(agentDir, "models.json"),
      `${JSON.stringify(
        {
          providers: {
            "omo-mock": {
              name: "local scripted provider",
              api: "openai-completions",
              baseUrl: providerUrl,
              apiKey: "mock",
              models: [
                {
                  id: "mock-1",
                  name: "Mock 1",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 200_000,
                  maxTokens: 8192,
                },
              ],
            },
          },
        },
        null,
        2,
      )}\n`,
    )
    await writeFile(join(agentDir, "auth.json"), '{"omo-mock":{"type":"api_key","key":"mock"}}\n')

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      XDG_CACHE_HOME: xdgCache,
      OMO_CODING_AGENT_DIR: agentDir,
      SENPI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    }
    const memory = OmoMemorySettingsSchema.parse({
      reflection: { category: "quick", merge: "auto", sandbox: "off", timeout_minutes: 1 },
    })
    const config: OmoConfig = {
      memory,
      categories: { quick: { model: "omo-mock/mock-1", reasoning: "high" } },
    }
    const loaded: SenpiOmoConfigResult = { config, diagnostics: [], layers: [], sources: [] }
    const model: SenpiModelPort = { provider: "omo-mock", id: "mock-1" }
    const api = new CapturedCompletionApi()
    const runner = new SenpiSubprocessRunner({
      identity,
      reservation: store,
      cwd: project,
      env,
      loadConfig: () => loaded,
      resolveModelRegistry: () => ({
        getAvailable: () => [model],
        find: (provider, modelId) => (provider === model.provider && modelId === model.id ? model : undefined),
      }),
      liveSession: () => ({ sessionId: "conversation-a", api }),
      getTranscriptState: () => journal.getState(),
      senpiCommand: process.execPath,
      senpiPrefixArgs: [SENPI_CLI],
      supervisorPath: SUPERVISOR,
      deadlineMs: 60_000,
    })

    const result = await runner.launch(reserved.run)
    const serializedRequests = JSON.stringify(requestBodies)
    expect(serializedRequests).toContain("Only files under MEMORY_DIR")
    expect(serializedRequests).toContain("write refused")
    expect(serializedRequests).toContain("MEMORY_DIR")
    expect(result.outcome).toBe("merged")
    expect(await readFile(parentPath, "utf8")).toContain("RETRIED_UNDER_MEMORY_DIR")
    expect(await readFile(parentPath, "utf8")).not.toContain("OUTSIDE_PARENT_WRITE")
    expect((await execFileAsync("git", ["status", "--porcelain"], { cwd: identity.paths.repo })).stdout).toBe("")
    expect(
      (await execFileAsync("git", ["show", "HEAD:reference/guarded.md"], { cwd: identity.paths.repo })).stdout,
    ).toContain("RETRIED_UNDER_MEMORY_DIR")
    expect(await repo.head()).not.toBe(baseSha)
  } finally {
    server.close()
  }
})
