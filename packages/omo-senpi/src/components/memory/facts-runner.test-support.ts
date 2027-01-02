import { expect, onTestFinished } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { appendFile, mkdtemp, readFile, readdir, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  FactsQueue,
  GitMemoryRepo,
  LockContentionError,
  buildIdentityPaths,
  type MemoryIdentity,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"
import { OmoMemorySettingsSchema } from "@oh-my-opencode/omo-config-core"
import type {
  ChildHandle,
  ChildModelRegistry,
  ChildSpec,
  InProcessRunnerLike,
  SenpiModelPort,
} from "@oh-my-opencode/senpi-task"

import { ModelRegistry, ModelRuntime } from "../../senpi-test-runtime"
import {
  FactsExtractorRunner as ProductionFactsExtractorRunner,
  type FactsExtractorRunnerOptions,
} from "./facts-runner"
import { createFactsRecordTool } from "./facts-record-tool"
import type { FactsRunLedger } from "./facts-runner-types"
import { rmEfaultTolerant } from "./teardown.test-support"

const runnersByRoot = new Map<string, Set<ProductionFactsExtractorRunner>>()

/**
 * The production runner, owned by the fixture whose root is its cwd: the fixture's teardown cancels
 * and awaits every such runner before removing the root. A test that times out leaves its drain
 * running; removing the root under it is what turned a slow Windows run into an ENOENT on
 * final.json and a leaked omo-facts-runner-* dir (#13319).
 */
export class FactsExtractorRunner extends ProductionFactsExtractorRunner {
  constructor(options: FactsExtractorRunnerOptions) {
    super(options)
    runnersByRoot.get(options.cwd)?.add(this)
  }
}

export const AVAILABLE_MODEL: SenpiModelPort = { provider: "omo-mock", id: "mock-1" }
export async function fixture(now?: () => Date, options: { readonly registerCleanup?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "omo-facts-runner-"))
  const runners = new Set<ProductionFactsExtractorRunner>()
  runnersByRoot.set(root, runners)
  const cleanup = async () => {
    runnersByRoot.delete(root)
    await Promise.all([...runners].map((runner) => runner.cancelActive()))
    await rmEfaultTolerant(root, { recursive: true, force: true })
  }
  if (options.registerCleanup !== false) onTestFinished(cleanup)
  const identity: MemoryIdentity = {
    id: "facts-agent",
    safeSlug: "facts-agent",
    paths: buildIdentityPaths(root, "facts-agent"),
  }
  const queue = new FactsQueue({ identityPaths: identity.paths, ...(now === undefined ? {} : { now }) })
  await enqueue(queue, identity, "session-1", "m1", "The project uses Bun.")
  return { root, identity, queue, cleanup }
}

/**
 * The registry snapshot as production captures it: the parent session's concrete ModelRegistry.
 * The runtime is created catalog-free (modelsPath: null) so the fixture owns exactly which models
 * exist - the shipped catalog would otherwise satisfy the quick chain on its own. An in-process
 * child shares this exact instance, so the facts child cannot drift onto another engine's model set.
 */
export function registrySnapshot(
  models: readonly { readonly id: string; readonly contextWindow?: number; readonly maxTokens?: number }[] = [
    { id: "mock-1" },
  ],
): ChildModelRegistry {
  const registry = new ModelRegistry(ModelRuntime.createSync({ modelsPath: null }))
  registry.registerProvider("omo-mock", {
    api: "openai-completions",
    baseUrl: "https://example.test",
    apiKey: "test-key",
    models: models.map((model) => ({
      id: model.id,
      name: `Mock ${model.id}`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow ?? 128_000,
      maxTokens: model.maxTokens ?? 8192,
    })),
  })
  return registry
}

export async function enqueue(
  queue: FactsQueue,
  identity: MemoryIdentity,
  conversationId: string,
  messageId: string,
  text: string,
): Promise<void> {
  const entries: TranscriptEntry[] = [
    {
      kind: "user",
      text,
      captured_at: "2026-08-10T00:00:00.000Z",
      sent_at: "2026-08-10T00:00:00.000Z",
      source_line_id: `${messageId}:user`,
      source_message_id: messageId,
    },
  ]
  await queue.enqueue({
    identity: identity.id,
    sessionId: conversationId,
    conversationId,
    entries,
  })
}

export function scriptedConfirmation(spec: ChildSpec) {
  if (spec.toolAllowlist?.length) return ""
  const { cited, notes } = JSON.parse(spec.prompt)
  if (notes) return JSON.stringify({ keep: notes.map((n: { index: number }) => n.index) })
  return JSON.stringify({
    after_end: "yes",
    differs: "yes",
    work_instruction: "yes",
    limits_complete: "yes",
    holds_again: "yes",
    words: cited.text,
    matter: cited.text,
  })
}

export function runnerOptions(
  root: string,
  identity: MemoryIdentity,
  queue: FactsQueue,
  mode: "fact" | "empty" | "malformed" | "fail" | "person" | "model-fallback" | "timeout",
  overrides: Partial<FactsExtractorRunnerOptions> = {},
): FactsExtractorRunnerOptions {
  const models = [AVAILABLE_MODEL]
  let inProcessAttempts = 0
  return {
    identity,
    queue,
    cwd: root,
    loadConfig: () => ({
      config: {
        categories: {
          quick:
            mode === "model-fallback"
              ? {
                  models: [
                    { model: "extension-only/primary", reasoning: "off" },
                    { model: "omo-mock/mock-1", reasoning: "minimal" },
                  ],
                }
              : { model: "omo-mock/mock-1" },
        },
      },
      diagnostics: [],
      layers: [],
      sources: [],
    }),
    resolveModelRegistry: () => ({
      getAvailable: () => models,
      find: (provider, modelId) =>
        models.find((candidate) => provider === candidate.provider && modelId === candidate.id),
      getProviderAuth: () => undefined,
    }),
    deadlineMs: 10_000,
    // Fresh per launch, exactly like production `randomUUID`: a pinned batchId would hide the
    // failure-identity collision that pruned-name reuse used to cause.
    createBatchId: () => randomUUID(),
    createRunner: (): InProcessRunnerLike => ({
      start: async (spec: ChildSpec): Promise<ChildHandle> => {
        inProcessAttempts += 1
        if (mode === "fail") throw new Error("facts child failed")
        if (mode === "timeout") return await new Promise<ChildHandle>(() => undefined)
        const tool = createFactsRecordTool({ exchanges: [], extractionPath: join(spec.sessionDir, "extraction.jsonl") })
        const payload = JSON.parse(spec.prompt.slice(spec.prompt.indexOf("{"))) as {
          readonly entries: readonly unknown[]
        }
        if (spec.toolAllowlist?.includes("record_fact")) {
          if (mode === "fact" || mode === "model-fallback") {
            await tool.execute("fact-1", {
              scope: "project",
              text: `fixture consumed ${payload.entries.length} queue entries`,
              date: "2026-08-10",
            })
          } else if (mode === "person") {
            await tool.execute("fact-1", {
              scope: "person",
              person: { name: "Mina", aliases: ["Min"] },
              text: "Mina prefers concise reviews.",
              date: "2026-08-10",
            })
          } else if (mode === "malformed") {
            await appendFile(
              join(spec.sessionDir, "extraction.jsonl"),
              '{"scope":"project","person":{"name":"Mina","aliases":[]},"text":"bad","date":"2026-08-10"}\n',
            )
          }
        }
        return {
          task_id: spec.taskId,
          sessionId: `session-${spec.taskId}`,
          effectiveModel: () => ({ provider: "qa", id: "gpt-6.3-astra" }),
          steer: async () => undefined,
          followUp: async () => undefined,
          abort: async () => undefined,
          subscribe: () => () => undefined,
          waitForIdle: async () => ({ status: "completed", finalResponse: scriptedConfirmation(spec) }),
          lastAssistantText: () => undefined,
          dispose: async () => undefined,
        }
      },
    }),
    now: () => new Date("2026-08-10T12:00:00.000Z"),
    ...overrides,
  }
}

/**
 * Every facts run dir's ledger, in creation order. A drain produces several runs whose ledgers
 * carry a frozen test clock, so the ordering frame is the directory's own creation timestamp
 * (nanosecond `birthtimeNs`), never the injected `now`.
 */
export async function runLedgers(identity: MemoryIdentity): Promise<FactsRunLedger[]> {
  const runs = join(identity.paths.facts, "runs")
  const names = await readdir(runs)
  const dated = await Promise.all(
    names.map(async (name) => ({
      name,
      createdAt: (await stat(join(runs, name), { bigint: true })).birthtimeNs,
      ledger: JSON.parse(await readFile(join(runs, name, "ledger.json"), "utf8")) as FactsRunLedger,
    })),
  )
  return dated
    .sort((left, right) =>
      left.createdAt === right.createdAt
        ? left.name.localeCompare(right.name)
        : left.createdAt < right.createdAt
          ? -1
          : 1,
    )
    .map((entry) => entry.ledger)
}

export async function onlyRunDir(identity: MemoryIdentity): Promise<string> {
  const runs = join(identity.paths.facts, "runs")
  const names = await readdir(runs)
  expect(names).toHaveLength(1)
  return join(runs, names[0] ?? "missing")
}
