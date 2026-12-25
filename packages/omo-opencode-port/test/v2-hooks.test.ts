// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { MicroFeatureRegistry } from "../src/kernel/composer.ts"
import { createV2PluginDef, type V2Context } from "../src/kernel/v2-adapter.ts"
import { defineFeature, type MicroFeature } from "../src/kernel/micro-feature.ts"
import { createKeywordModesFeature } from "../src/features/keyword-modes.ts"
import { createKibitzerFeature, KibitzerQueue } from "../src/features/kibitzer.ts"
import { createMemoryFeature, type MemoryEnginePort, type MemoryRecord } from "../src/features/memory.ts"
import { loadUltraworkPrompt } from "../src/prompts/ultrawork-prompts.ts"

interface FakeEditorTool { name: string; description: string; execute: (i: unknown, c: never) => Promise<{ content: Array<{ type: string; text: string }> }> }
type HookCb = (input: Record<string, unknown>) => Promise<void>

interface FakeV2 {
  ctx: V2Context
  tools: FakeEditorTool[]
  hooks: Map<string, HookCb>
  hookOrder: string[]
  disposed: string[]
  gatePrompts: Array<Record<string, unknown>>
  announced: string[]
}

function fakeCtx(opts: { withHook?: boolean; failingHookNames?: Set<string> } = {}): FakeV2 {
  const tools: FakeEditorTool[] = []
  const hooks = new Map<string, HookCb>()
  const hookOrder: string[] = []
  const disposed: string[] = []
  const gatePrompts: Array<Record<string, unknown>> = []
  const announced: string[] = []
  const ctx: V2Context = {
    location: { directory: "/tmp" },
    options: {},
    session: {
      prompt: async (input) => { gatePrompts.push(input); return {} },
      ...(opts.withHook === false ? {} : {
        hook: async (name: string, cb: HookCb) => {
          hookOrder.push(name)
          if (opts.failingHookNames?.has(name)) throw new Error(`hook ${name} unavailable`)
          hooks.set(name, cb)
          return { dispose() { disposed.push(name) } }
        },
      }),
    },
    tool: {
      async transform(cb) {
        cb({
          namespace() {},
          add(t) { tools.push(t as unknown as FakeEditorTool) },
        })
        return { dispose() {} }
      },
    },
  }
  return { ctx, tools, hooks, hookOrder, disposed, gatePrompts, announced }
}

function fakeMemoryEngine(seedText?: string): MemoryEnginePort {
  const records: MemoryRecord[] = []
  if (seedText) records.push({ id: "mem-seed-1", text: seedText, tags: [], createdAt: "2026-01-01T00:00:00.000Z" })
  return {
    async remember(_agentID, text, tags = []) {
      const rec: MemoryRecord = { id: `mem-${records.length + 1}`, text, tags: [...tags], createdAt: "2026-01-01T00:00:00.000Z" }
      records.push(rec)
      return { id: rec.id }
    },
    async search() { return [] },
    async list() { return [...records] },
    async recall(_agentID, id) { return records.find((r) => r.id === id) ?? null },
  }
}

function throwingPromptFeature(): MicroFeature {
  return defineFeature({
    name: "test-throwing-prompt-handler",
    apiVersion: 1,
    init() {
      return {
        hooks: [{
          slot: "prompt.admission",
          mode: "open" as const,
          handler: async () => { throw new Error("boom from first prompt handler") },
        }],
      }
    },
  })
}

function appendedPartFeature(): MicroFeature {
  return defineFeature({
    name: "test-appended-prompt-part",
    apiVersion: 1,
    init() {
      return {
        hooks: [{
          slot: "prompt.admission",
          mode: "open" as const,
          handler: async (...args: unknown[]) => {
            const output = args[1] as { message: { parts: Array<Record<string, unknown>> } }
            output.message.parts.push({ type: "text", text: "<injected synthetic prompt delta>", marker: "test-synthetic", synthetic: true })
          },
        }],
      }
    },
  })
}

async function setupWith(fake: FakeV2, features: unknown[], extra: { options?: Record<string, unknown>; durableConfig?: Record<string, unknown> } = {}): Promise<() => Promise<void>> {
  const def = createV2PluginDef({
    id: "omo-opencode-port",
    registry: new MicroFeatureRegistry(features as MicroFeature[]),
    announce: (m) => fake.announced.push(m),
    options: extra.options ?? {},
    durableConfig: extra.durableConfig ?? {},
  })
  return def.setup(fake.ctx)
}

function systemTexts(system: unknown[]): string[] {
  return system.map((p) => (p as Record<string, unknown>)["text"] as string)
}

describe("V2 session hook bridge", () => {
  let savedEnv: string | undefined
  beforeEach(() => {
    savedEnv = process.env.OMO_PORT_KIBITZER
    delete process.env.OMO_PORT_KIBITZER
  })
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.OMO_PORT_KIBITZER
    else process.env.OMO_PORT_KIBITZER = savedEnv
  })

  test("#given keyword + context features #when setup runs #then prompt/context/compaction hooks register and a prompt hook ultrawork turn folds the directive into prompt.text", async () => {
    // given
    const queue = new KibitzerQueue()
    const fake = fakeCtx()
    const cleanup = await setupWith(fake, [
      createKeywordModesFeature(),
      createMemoryFeature(fakeMemoryEngine()),
      createKibitzerFeature({ queue }),
    ])
    // then (registration)
    expect([...fake.hooks.keys()].sort()).toEqual(["compaction", "context", "prompt"])
    expect(fake.announced.join(" ")).toContain("3 bridged hooks (prompt,context,compaction)")
    // when
    const promptInput: Record<string, unknown> = {
      sessionID: "ses-ultrawork-1",
      messageID: "msg-1",
      prompt: { text: "please ultrawork this" },
      delivery: "prompt",
    }
    await fake.hooks.get("prompt")!(promptInput)
    // then admission-time delivery folds the appended directive part into
    // prompt.text (gate session.prompt during admission is dropped by host)
    expect(fake.gatePrompts).toHaveLength(0)
    const folded = String((promptInput["prompt"] as Record<string, unknown>)["text"])
    expect(folded.startsWith("please ultrawork this")).toBe(true)
    expect(folded).toContain(loadUltraworkPrompt())
    // when cleanup runs
    await cleanup()
    // then (hook disposers chained in reverse registration order)
    expect(fake.disposed).toEqual(["compaction", "context", "prompt"])
  })

  test("#given a throwing prompt handler before a part-appending handler #when the prompt hook runs #then the throw is contained and only the appended delta folds into prompt.text", async () => {
    // given
    const fake = fakeCtx()
    const cleanup = await setupWith(fake, [throwingPromptFeature(), appendedPartFeature()])
    const promptInput: Record<string, unknown> = {
      sessionID: "ses-fold-1",
      messageID: "msg-1",
      prompt: { text: "hello v2" },
    }
    // when
    await fake.hooks.get("prompt")!(promptInput)
    // then
    expect((promptInput["prompt"] as Record<string, unknown>)["text"]).toBe("hello v2\n<injected synthetic prompt delta>")
    expect(fake.gatePrompts).toHaveLength(0)
    await cleanup()
  })

  test("#given kibitzer gates enabled (durable config + options + env) #when the context hook runs #then the nudge drains take-once into system, and the compaction hook drops held nudges", async () => {
    // given (gate recipe mirrors test/kibitzer.test.ts)
    process.env.OMO_PORT_KIBITZER = "1"
    const queue = new KibitzerQueue()
    const fake = fakeCtx()
    const cleanup = await setupWith(fake, [
      createMemoryFeature(fakeMemoryEngine("prefer bun test in this repo")),
      createKibitzerFeature({ queue }),
    ], { options: { kibitzer: true }, durableConfig: { kibitzer: { enabled: true } } })
    expect(fake.announced.join(" ")).toContain("3 bridged hooks (prompt,context,compaction)")
    const enqueueTool = fake.tools.find((t) => t.name === "kibitzer_enqueue")!
    const enqueued = await enqueueTool.execute({ sessionID: "child-1", text: "check the logs from V2" }, { sessionID: "parent-1", agent: "sisyphus" } as never)
    expect(enqueued.content[0]?.text).toContain('"enqueued":true')
    expect(queue.count("child-1")).toBe(1)
    // when the context hook runs
    const system: unknown[] = [{ type: "text", text: "BASE SYSTEM" }]
    const messages = [{ parts: [{ type: "text", text: "working" }] }]
    await fake.hooks.get("context")!({ sessionID: "child-1", agent: "sisyphus", system, messages, options: {}, tools: {} })
    // then (new parts appended to system; original messages untouched; take-once drained)
    const texts = systemTexts(system)
    expect(texts[0]).toBe("BASE SYSTEM")
    expect(texts.join("\n")).toContain("<memory-pin>")
    expect(texts.join("\n")).toContain("prefer bun test in this repo")
    expect(texts).toContain("check the logs from V2")
    expect(messages[0]?.parts.map((p) => p.text)).toEqual(["working"])
    expect(queue.count("child-1")).toBe(0)
    // when the context hook runs again for the same session
    const system2: unknown[] = [{ type: "text", text: "BASE SYSTEM 2" }]
    await fake.hooks.get("context")!({ sessionID: "child-1", agent: "sisyphus", system: system2, messages: [{ parts: [{ type: "text", text: "more" }] }], options: {}, tools: {} })
    // then (no nudge redelivery, no second memory pin)
    expect(systemTexts(system2)).toEqual(["BASE SYSTEM 2"])
    // when compaction runs with a held nudge
    queue.enqueue({ sessionID: "child-1", text: "stale hint" })
    await fake.hooks.get("compaction")!({ sessionID: "child-1", agent: "sisyphus", system: [], messages: [], options: {}, tools: {}, result: undefined })
    // then (held nudges dropped)
    expect(queue.count("child-1")).toBe(0)
    expect(queue.drainTakeOnce("child-1")).toEqual([])
    await cleanup()
    expect(fake.disposed).toEqual(["compaction", "context", "prompt"])
  })

  test("#given a host without session.hook #when setup runs #then registration is skipped silently and cleanup still works", async () => {
    // given
    const fake = fakeCtx({ withHook: false })
    // when
    const cleanup = await setupWith(fake, [createKeywordModesFeature()])
    // then
    expect(fake.hooks.size).toBe(0)
    expect(fake.announced.join(" ")).toContain("0 bridged hooks (none)")
    await cleanup()
  })

  test("#given session.hook rejecting the prompt hook #when setup runs #then the remaining hooks still bridge", async () => {
    // given
    const queue = new KibitzerQueue()
    const fake = fakeCtx({ failingHookNames: new Set(["prompt"]) })
    // when
    const cleanup = await setupWith(fake, [
      createKeywordModesFeature(),
      createMemoryFeature(fakeMemoryEngine()),
      createKibitzerFeature({ queue }),
    ])
    // then
    expect([...fake.hooks.keys()].sort()).toEqual(["compaction", "context"])
    expect(fake.announced.join(" ")).toContain("2 bridged hooks (context,compaction)")
    await cleanup()
    expect(fake.disposed).toEqual(["compaction", "context"])
  })
})
