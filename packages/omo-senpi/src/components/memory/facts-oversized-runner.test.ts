import { expect, onTestFinished, test } from "bun:test"
import type { AgentSession, CreateAgentSessionOptions } from "@code-yeongyu/senpi"
import {
  FactsFailureStore,
  FactsQueue,
  GitMemoryRepo,
  factsQueuePaths,
  loadFactsPersona,
} from "@oh-my-opencode/memory-core"
import type { ChildSessionEvent, ChildSessionListener, CreateChildSession } from "@oh-my-opencode/senpi-task"
import { mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"

import { ModelRegistry, ModelRuntime } from "../../senpi-test-runtime"
import type { FactsRecordTool } from "./facts-record-tool"
import {
  enqueue,
  fixture,
  onlyRunDir,
  registrySnapshot,
  runLedgers,
  runnerOptions,
  FactsExtractorRunner,
} from "./facts-runner.test-support"

const SOURCE = `Old preference: tabs.\n${'context é🌍\\"\n'.repeat(12_000)}\nCorrection: spaces supersedes tabs.`
type Mode =
  | "success"
  | "compaction_start"
  | "resume_context_reduced"
  | "length"
  | "bytes"
  | "hang"
  | "create-failed"
  | "missing-extraction"
  | "append-directory"

function childFactory(
  modes: Mode | readonly Mode[],
  captured: CreateAgentSessionOptions[],
  prompts: string[],
  started: () => void = () => undefined,
  extractionPath: () => Promise<string> = async () => {
    throw new Error("fixture has no extraction path")
  },
): CreateChildSession {
  return async (options) => {
    const mode = Array.isArray(modes) ? (modes[captured.length] ?? "success") : modes
    captured.push(options)
    if (mode === "create-failed") throw new Error("construction crash")
    const listeners = new Set<ChildSessionListener>()
    const emit = (event: ChildSessionEvent) => {
      for (const listener of listeners) listener(event)
    }
    const tool = options.customTools?.find((tool) => tool.name === "record_fact") as FactsRecordTool | undefined
    if (tool === undefined) throw new Error("missing facts tool")
    let release: (() => void) | undefined
    const streamFunction: AgentSession["agent"]["streamFunction"] = () => {
      throw new Error("fixture does not call a provider")
    }
    return {
      agent: { streamFunction },
      abortCompaction: () => undefined,
      setAutoCompactionEnabled: () => undefined,
      sessionId: `oversized-${captured.length}`,
      prompt: async (prompt) => {
        prompts.push(prompt)
        if (mode === "hang")
          return new Promise<void>((resolve) => {
            release = resolve
            started()
          })
        if (mode === "compaction_start" || mode === "resume_context_reduced") emit({ type: mode })
        if (mode === "length")
          emit({ type: "message_end", message: { role: "assistant", stopReason: "length", content: [] } })
        if (mode === "missing-extraction") await rm(await extractionPath())
        if (mode === "append-directory") {
          const path = await extractionPath()
          await rm(path)
          await mkdir(path)
        }
        if (mode === "missing-extraction") {
          emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } })
          return
        }
        const result = await tool.execute("fact", {
          scope: "project",
          text: mode === "bytes" ? "x".repeat(131_072) : "spaces supersedes tabs",
          date: "2026-08-10",
        })
        if (mode !== "success") expect(result.isError).toBe(true)
        emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } })
      },
      steer: async () => "handled",
      followUp: async () => "handled",
      abort: async () => {
        release?.()
      },
      subscribe: (listener: ChildSessionListener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      getLastAssistantText: () => undefined,
      dispose: () => undefined,
    }
  }
}

async function setup(mode: Mode | readonly Mode[] = "success", started?: () => void) {
  const f = await fixture()
  await f.queue.markConsumed(await f.queue.listPending())
  await enqueue(f.queue, f.identity, "large", "last", SOURCE)
  const captured: CreateAgentSessionOptions[] = []
  const prompts: string[] = []
  const registry = registrySnapshot([
    { id: "mock-1", contextWindow: 1_048_576, maxTokens: 8192 },
    { id: "mock-2", contextWindow: 16384, maxTokens: 1024 },
  ])
  const options = runnerOptions(f.root, f.identity, f.queue, "empty", {
    env: { HOME: f.root },
    createRunner: undefined,
    createSession: childFactory(mode, captured, prompts, started, async () =>
      join(await onlyRunDir(f.identity), "extraction.jsonl"),
    ),
    resolveModelRegistry: () => registry,
    loadConfig: () => ({
      config: { categories: { quick: { models: [{ model: "omo-mock/mock-1" }, { model: "omo-mock/mock-2" }] } } },
      diagnostics: [],
      layers: [],
      sources: [],
    }),
  })
  return { ...f, options, captured, prompts }
}

test("#given ordinary work and two eligible oversized entries #when draining #then ordinary batching stays intact and each complete oversized input commits once", async () => {
  const f = await setup()
  await enqueue(f.queue, f.identity, "large-two", "last-two", SOURCE)
  await enqueue(f.queue, f.identity, "small", "small-last", "small source")
  expect((await new FactsExtractorRunner(f.options).launchPending()).status).toBe("committed")
  const ledgers = await runLedgers(f.identity)
  expect(ledgers.map((ledger) => ledger.queued.length)).toEqual([1, 1, 1])
  expect(ledgers[0]?.queued[0]?.conversationId).toBe("small")
  expect(f.prompts).toHaveLength(3)
  for (const prompt of f.prompts.slice(1)) {
    const payload = JSON.parse(prompt.slice(prompt.indexOf("\n\n") + 2))
    expect(payload.entries[0].entries[0].text).toBe(SOURCE)
  }
  for (const options of f.captured.slice(1)) {
    expect(options.settingsManager?.getRetryFallbackSettings().modelFallback).toBe(false)
    expect(options.settingsManager?.getRetrySettings().maxRetries).toBe(0)
    expect(options.model?.id).toBe("mock-1")
  }
  expect(await f.queue.listPending()).toHaveLength(0)
  expect((await new FactsFailureStore({ identityPaths: f.identity.paths }).readFailures()).entries).toHaveLength(0)
}, 30_000)

async function setupTwoOversizedHeads(modes: readonly Mode[]) {
  const f = await setup(modes)
  await enqueue(f.queue, f.identity, "large", "large-small", "small successor of the failed head")
  await enqueue(f.queue, f.identity, "large-two", "last-two", SOURCE)
  await enqueue(f.queue, f.identity, "large-two", "large-two-small", "small successor of the other head")
  return f
}

test("#given two oversized heads with smaller successors and a local guard rejection on the first #when draining #then one extra selection launches the other oversized head, not the failed successor (#18239)", async () => {
  // given: no ordinary head fits (both heads are oversized), so the first launch is one
  // admitted oversized entry and its guard rejection is local to that conversation.
  const f = await setupTwoOversizedHeads(["compaction_start", "success"])

  // when
  const result = await new FactsExtractorRunner(f.options).launchPending()

  // then: the original failure is reported, exactly one extra launch ran, and it carried the
  // other conversation's oversized head - never the failed conversation's smaller successor.
  expect(result.status).toBe("failed")
  expect(f.prompts).toHaveLength(2)
  const launched = (await runLedgers(f.identity)).map((ledger) => ledger.queued[0]?.conversationId)
  expect(new Set(launched)).toEqual(new Set(["large", "large-two"]))
  const failures = (await new FactsFailureStore({ identityPaths: f.identity.paths }).readFailures()).entries
  expect(failures).toHaveLength(1)
  expect(failures[0]?.conversationId).toBe(launched[0])
  const pending = await f.queue.listPending()
  expect(pending.map((entry) => entry.range.end_message_id).sort()).toEqual(
    ["large-small", "large-two-small", failures[0]?.end_message_id].sort(),
  )
}, 30_000)

test("#given two oversized heads and extraction.jsonl missing at finalize #when draining #then the ENOENT stops the drain with no extra selection (#18239)", async () => {
  // given: the first child settles cleanly but its extraction file is gone, so finalize reads
  // ENOENT - a shared/unknown I/O failure, not a deterministic rejection of that batch.
  const f = await setupTwoOversizedHeads(["missing-extraction", "success"])

  // when
  const result = await new FactsExtractorRunner(f.options).launchPending()

  // then: the failure is recorded as before, but no extra selection launches the other head.
  expect(result.status).toBe("failed")
  expect(f.prompts).toHaveLength(1)
  expect(await runLedgers(f.identity)).toHaveLength(1)
  const failures = (await new FactsFailureStore({ identityPaths: f.identity.paths }).readFailures()).entries
  expect(failures).toHaveLength(1)
  expect(failures[0]?.lastReason).toBe("invalid_extraction")
  expect(await f.queue.listPending()).toHaveLength(4)
}, 30_000)

test("#given two oversized heads and record_fact appending to a directory #when draining #then the EISDIR stops the drain with no extra selection (#18239)", async () => {
  // given: the oversized child's record_fact append hits EISDIR - an I/O failure the guard
  // must classify shared/unknown, never as a local rejection of that entry.
  const f = await setupTwoOversizedHeads(["append-directory", "success"])

  // when
  const result = await new FactsExtractorRunner(f.options).launchPending()

  // then: recorded as a child exit, and no extra selection launches the other head.
  expect(result.status).toBe("failed")
  expect(f.prompts).toHaveLength(1)
  expect(await runLedgers(f.identity)).toHaveLength(1)
  const failures = (await new FactsFailureStore({ identityPaths: f.identity.paths }).readFailures()).entries
  expect(failures).toHaveLength(1)
  expect(failures[0]?.lastReason).toBe("child_exit")
  expect(await f.queue.listPending()).toHaveLength(4)
}, 30_000)

test("#given a first-prompt guard failure or constructor crash #when the child settles #then original queue and watermarks survive with no smaller fallback", async () => {
  for (const mode of ["compaction_start", "resume_context_reduced", "length", "bytes", "create-failed"] as const) {
    const f = await setup(mode)
    const pending = await f.queue.listPending()
    const consumed = await readFile(factsQueuePaths(f.identity.paths).consumedPath, "utf8")
    expect((await new FactsExtractorRunner(f.options).launchPending()).status).toBe("failed")
    expect(await f.queue.listPending()).toEqual(pending)
    expect(await readFile(factsQueuePaths(f.identity.paths).consumedPath, "utf8")).toBe(consumed)
    expect(f.captured).toHaveLength(1)
    const repo = new GitMemoryRepo({ dir: f.identity.paths.repo, agentId: f.identity.id })
    expect((await repo.log()).filter((commit) => commit.trailers["Omo-Facts-Batch"] !== undefined)).toHaveLength(0)
  }
}, 30_000)

test("#given a bounded child cancelled during extraction #when cancellation settles #then no outcome or consume is published", async () => {
  let notify: (() => void) | undefined
  const started = new Promise<void>((resolve) => {
    notify = resolve
  })
  const f = await setup("hang", () => notify?.())
  const pending = await f.queue.listPending()
  const runner = new FactsExtractorRunner(f.options)
  const launch = runner.launchPending()
  await started
  await runner.cancelActive()
  await launch
  expect(await f.queue.listPending()).toEqual(pending)
  expect(
    await readFile(join(await onlyRunDir(f.identity), "outcome.json"), "utf8").catch(() => undefined),
  ).toBeUndefined()
}, 30_000)

test("#given a bounded child exceeds the existing deadline #when aborted #then it fails without consuming input", async () => {
  const f = await setup("hang")
  expect((await new FactsExtractorRunner({ ...f.options, deadlineMs: 40 }).launchPending()).status).toBe("failed")
  expect(await f.queue.listPending()).toHaveLength(1)
  const outcome = JSON.parse(await readFile(join(await onlyRunDir(f.identity), "outcome.json"), "utf8"))
  expect(outcome.timedOut).toBe(true)
}, 30_000)

test("#given oversized apply commits before queue cleanup crashes #when reconciling #then its receipt recovers exactly once", async () => {
  const f = await setup()
  class CrashQueue extends FactsQueue {
    override async markConsumed(): Promise<void> {
      throw new Error("cleanup crash after apply")
    }
  }
  const crashing = new CrashQueue({ identityPaths: f.identity.paths })
  await expect(new FactsExtractorRunner({ ...f.options, queue: crashing }).launchPending()).rejects.toThrow(
    "cleanup crash after apply",
  )
  expect(await f.queue.listPending()).toHaveLength(1)
  expect((await new FactsExtractorRunner(f.options).reconcilePending()).status).toBe("empty")
  expect(await f.queue.listPending()).toHaveLength(0)
  const repo = new GitMemoryRepo({ dir: f.identity.paths.repo, agentId: f.identity.id })
  expect((await repo.log()).filter((commit) => commit.trailers["Omo-Facts-Batch"] !== undefined)).toHaveLength(1)
  expect(f.captured).toHaveLength(1)
}, 30_000)

test("#given a small and an oversized entry #when real children extract both #then the oversized run sends the same facts persona", async () => {
  const f = await fixture()
  await f.queue.markConsumed(await f.queue.listPending())
  await enqueue(f.queue, f.identity, "small", "small-last", "small source")
  await enqueue(f.queue, f.identity, "large", "last", SOURCE)
  const sent: { readonly system: unknown; readonly large: boolean }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const text = await request.text()
      const body = JSON.parse(text) as { messages: { role: string; content: unknown }[] }
      sent.push({
        system: body.messages.find((message) => message.role === "system")?.content,
        large: text.length > SOURCE.length,
      })
      const base = { id: "completion-1", object: "chat.completion.chunk", created: 1, model: "mock-1" }
      const chunks = [
        {
          ...base,
          choices: [{ index: 0, delta: { role: "assistant", content: "No new facts." }, finish_reason: null }],
        },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ]
      return new Response(
        [...chunks.map((chunk) => JSON.stringify(chunk)), "[DONE]"].map((d) => `data: ${d}\n\n`).join(""),
        {
          headers: { "content-type": "text/event-stream" },
        },
      )
    },
  })
  onTestFinished(() => server.stop(true))
  const registry = new ModelRegistry(ModelRuntime.createSync({ modelsPath: null }))
  registry.registerProvider("omo-mock", {
    api: "openai-completions",
    baseUrl: `${server.url}v1`,
    apiKey: "fixture-key",
    models: [
      {
        id: "mock-1",
        name: "mock-1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_048_576,
        maxTokens: 8192,
      },
    ],
  })
  const options = runnerOptions(f.root, f.identity, f.queue, "empty", {
    env: { HOME: f.root },
    createRunner: undefined,
    resolveModelRegistry: () => registry,
  })
  expect((await new FactsExtractorRunner(options).launchPending()).status).toBe("no_facts")
  expect(sent.map((request) => request.large)).toEqual([false, true])
  expect(sent[0]?.system).toStartWith(loadFactsPersona().trim())
  expect(sent[1]?.system).toBe(sent[0]?.system)
})
