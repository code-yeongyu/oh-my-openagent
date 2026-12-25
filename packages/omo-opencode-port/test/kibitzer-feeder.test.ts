import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createKibitzerFeature, KibitzerQueue, type KibitzerFeatureDeps } from "../src/features/kibitzer.ts"
import {
  boundFeederText,
  buildFeederSnapshot,
  createKibitzerFeeder,
  decideFeederWake,
  parseFeederJudgeOutput,
  type KibitzerFeeder,
  type KibitzerFeederDeps,
} from "../src/features/kibitzer-feeder.ts"
import type { MemoryRecallDocument } from "../src/features/memory.ts"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { Registration } from "../src/kernel/micro-feature.ts"

const CORPUS: readonly MemoryRecallDocument[] = [
  {
    path: "notes/deploy-fridays.md",
    description: "deploys happen on fridays",
    body: "Deploys happen on fridays. The rollback step takes hours, so monday deploys stay rare.",
  },
  {
    path: "notes/changelog.md",
    description: "changelog entries stay short",
    body: "Keep changelog entries short. Long entries hide the breaking change at the end.",
  },
  {
    path: "notes/rollback-window.md",
    description: "rollback completes within one hour",
    body: "A rollback completes within one hour when the migration ran before noon.",
  },
]

const HINTS: Record<string, string> = {
  "notes/deploy-fridays.md": "The note records that deploys happen on fridays.",
  "notes/changelog.md": "The note records that changelog entries stay short.",
  "notes/rollback-window.md": "The note records that a rollback completes within one hour.",
}

function userMessage(text: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return { info: { role: "user", ...(extra ?? {}) }, parts: [{ type: "text", text }] }
}

function assistantMessage(text: string): Record<string, unknown> {
  return { info: { role: "assistant" }, parts: [{ type: "text", text }] }
}

function toolMessage(argsText: string, resultText: string): Record<string, unknown> {
  return {
    info: { role: "assistant" },
    parts: [
      {
        type: "tool",
        tool: "bash",
        id: "call-1",
        args: { command: argsText },
        state: { status: "completed", output: resultText },
      },
    ],
  }
}

function firstCandidatePath(prompt: string): string {
  const match = /- \[\[([^\]]+)\]\]/.exec(prompt)
  if (!match?.[1]) throw new Error(`no candidate in judge prompt:\n${prompt}`)
  return match[1]
}

interface JudgeFake {
  calls: string[]
  generateText(prompt: string): Promise<string>
}

function judgeFake(respond: (prompt: string) => string): JudgeFake {
  const calls: string[] = []
  return {
    calls,
    async generateText(prompt: string) {
      calls.push(prompt)
      return respond(prompt)
    },
  }
}

function happyJudge(): JudgeFake {
  return judgeFake((prompt) => {
    const path = firstCandidatePath(prompt)
    return JSON.stringify({ path, hint: HINTS[path] ?? "The note records that a fact was stored." })
  })
}

interface FeederHarness {
  feeder: KibitzerFeeder
  queue: KibitzerQueue
  judge: JudgeFake
  advance(ms: number): void
}

function makeFeeder(
  input: {
    judge?: JudgeFake
    corpus?: readonly MemoryRecallDocument[]
    messages?: unknown[]
    enabled?: boolean
    generateAbsent?: boolean
  } = {},
): FeederHarness {
  const queue = new KibitzerQueue()
  const judge = input.judge ?? happyJudge()
  let clock = 1_000_000
  const deps: KibitzerFeederDeps = {
    enqueue: (nudge) => queue.enqueue(nudge),
    queueCount: (sessionID) => queue.count(sessionID),
    isEnabled: () => input.enabled ?? true,
    resolveGenerateText: () => undefined,
    resolveCorpus: async () => input.corpus ?? CORPUS,
    fetchMessages: async () => ({ data: input.messages ?? [] }),
    now: () => clock,
  }
  if (!input.generateAbsent) deps.generateText = (prompt: string) => judge.generateText(prompt)
  return {
    feeder: createKibitzerFeeder(deps),
    queue,
    judge,
    advance(ms: number) {
      clock += ms
    },
  }
}

function snapshotFor(sessionID: string, raw: unknown[]): ReturnType<typeof buildFeederSnapshot> {
  return buildFeederSnapshot(sessionID, raw)
}

describe("kibitzer feeder snapshot", () => {
  it("#then bounds prompt, assistant, tool args, and result bodies to the senpi caps", () => {
    // given
    const raw = [
      userMessage("p".repeat(5000)),
      assistantMessage("a".repeat(2000)),
      toolMessage("t".repeat(1000), "r".repeat(1000)),
    ]
    // when
    const snapshot = buildFeederSnapshot("s-1", raw)
    const byKind = new Map(snapshot.events.map((e) => [e.kind, e]))
    // then
    expect(byKind.get("prompt")?.body.length).toBeLessThanOrEqual(4000)
    expect(byKind.get("prompt")?.body).toContain("[+")
    expect(byKind.get("prompt")?.truncated).toBe(true)
    expect(byKind.get("assistant")?.body.length).toBeLessThanOrEqual(1500)
    expect(byKind.get("tool_call")?.body.length).toBeLessThanOrEqual(400)
    expect(byKind.get("tool_result")?.body.length).toBeLessThanOrEqual(600)
  })

  it("#then redacts credential material before truncation", () => {
    // given
    const secret = "hunter2password"
    const text = `see https://user:${secret}@example.com/path and deploy fridays`
    // when
    const bounded = boundFeederText(text, 4000)
    const snapshot = buildFeederSnapshot("s-1", [userMessage(`${"x".repeat(3990)} https://user:${secret}@example.com`)])
    // then
    expect(bounded.body).not.toContain(secret)
    expect(snapshot.events[0]?.body).not.toContain(secret)
  })

  it("#then keeps the newest 20 events verbatim and folds older ones into a bounded digest", () => {
    // given
    const raw = Array.from({ length: 25 }, (_, i) => userMessage(`turn ${i} about deploy fridays`))
    // when
    const snapshot = buildFeederSnapshot("s-1", raw)
    // then
    expect(snapshot.events).toHaveLength(20)
    expect(snapshot.events[0]?.body).toContain("turn 5")
    expect(snapshot.digest?.count).toBe(5)
    expect(snapshot.digest?.line.length).toBeLessThanOrEqual(1024)
    expect(snapshot.digest?.line).toContain("earlier events folded")
  })

  it("#then takes the newest six USER texts and excludes system and hidden channels from the planner window", () => {
    // given
    const raw: unknown[] = [
      { info: { role: "system" }, parts: [{ type: "text", text: "system prompt about changelog short" }] },
      userMessage("first user turn about deploy"),
      { role: "user", customType: "omo-kibitzer:recall", parts: [{ type: "text", text: "hidden hint echo deploy fridays" }] },
      userMessage('<recalled-memory source="[[notes/deploy-fridays.md]]">a drained block</recalled-memory>'),
      assistantMessage("assistant reply about rollback"),
      ...Array.from({ length: 6 }, (_, i) => userMessage(`user turn ${i} deploy fridays`)),
      userMessage("latest user turn about fridays"),
    ]
    // when
    const snapshot = buildFeederSnapshot("s-1", raw)
    // then
    expect(snapshot.userTexts).toHaveLength(6)
    expect(snapshot.userTexts[0]).toContain("latest user turn")
    expect(snapshot.userTexts.join("\n")).not.toContain("system prompt")
    expect(snapshot.userTexts.join("\n")).not.toContain("hidden hint echo")
    expect(snapshot.userTexts.join("\n")).not.toContain("drained block")
    expect(snapshot.transcript.map((t) => t.role)).not.toContain("system")
  })
})

describe("kibitzer feeder wake policy", () => {
  it("#then mirrors decideWake silence order and the system/ exclusion", () => {
    // given
    const candidates = [
      { path: "notes/a.md", description: "a", excerpt: "a", score: 0.1 },
      { path: "system/policy.md", description: "s", excerpt: "s", score: 0.2 },
    ]
    const base = { offered: new Set<string>(), surfaced: new Set<string>(), maxItems: 2, cooldownExhausted: false }
    // when / then
    expect(decideFeederWake({ ...base, candidates: [], offered: base.offered, surfaced: base.surfaced, maxItems: 2, cooldownExhausted: false }).wake).toBe(false)
    expect(decideFeederWake({ candidates, offered: base.offered, surfaced: base.surfaced, maxItems: 0, cooldownExhausted: false })).toEqual({ wake: false, reason: "max_items_zero" })
    expect(decideFeederWake({ candidates, offered: new Set(["notes/a.md"]), surfaced: base.surfaced, maxItems: 2, cooldownExhausted: false })).toEqual({ wake: false, reason: "no_new_candidate" })
    expect(decideFeederWake({ candidates, offered: base.offered, surfaced: base.surfaced, maxItems: 2, cooldownExhausted: true })).toEqual({ wake: false, reason: "cooldown" })
    const woke = decideFeederWake({ candidates, offered: base.offered, surfaced: base.surfaced, maxItems: 2, cooldownExhausted: false })
    expect(woke.wake).toBe(true)
    if (woke.wake) expect(woke.candidates.map((c) => c.path)).toEqual(["notes/a.md"])
  })

  it("#then stays silent without a judge call when nothing matches and when nothing is new since the last offer", async () => {
    // given
    const silentJudge = judgeFake(() => JSON.stringify({ path: null, hint: null }))
    const { feeder, queue, judge } = makeFeeder({ judge: silentJudge })
    const noMatch = snapshotFor("s-1", [userMessage("tell me about quantum zebra juggling")])
    const match = snapshotFor("s-1", [userMessage("deploy fridays please")])
    // when
    const first = await feeder.offerSnapshot("s-1", noMatch)
    const second = await feeder.offerSnapshot("s-1", match)
    const third = await feeder.offerSnapshot("s-1", match)
    // then
    expect(first).toMatchObject({ action: "silence", reason: "no_candidates", judgeCalled: false })
    expect(second).toMatchObject({ action: "woke", judgeCalled: true, enqueued: 0 })
    expect(third).toMatchObject({ action: "silence", reason: "no_new_candidate", judgeCalled: false })
    expect(judge.calls).toHaveLength(1)
    expect(queue.count("s-1")).toBe(0)
  })

  it("#then blocks the third accepted wake inside ten minutes and allows it after the window slides", async () => {
    // given
    const { feeder, queue, judge, advance } = makeFeeder()
    const offers = [
      snapshotFor("s-1", [userMessage("deploy fridays please")]),
      snapshotFor("s-1", [userMessage("changelog short entries please")]),
      snapshotFor("s-1", [userMessage("rollback within one hour")]),
    ]
    // when
    const first = await feeder.offerSnapshot("s-1", offers[0]!)
    const second = await feeder.offerSnapshot("s-1", offers[1]!)
    const blocked = await feeder.offerSnapshot("s-1", offers[2]!)
    advance(600_001)
    const afterWindow = await feeder.offerSnapshot("s-1", offers[2]!)
    // then
    expect(first).toMatchObject({ action: "woke", enqueued: 1 })
    expect(second).toMatchObject({ action: "woke", enqueued: 1 })
    expect(blocked).toMatchObject({ action: "silence", reason: "cooldown", judgeCalled: false })
    expect(afterWindow).toMatchObject({ action: "woke", enqueued: 1 })
    expect(judge.calls).toHaveLength(3)
    expect(queue.count("s-1")).toBe(3)
    expect(feeder.status()).toMatchObject({ active: true, wakesOffered: 3, wakesAccepted: 3 })
  })
})

describe("kibitzer feeder judge", () => {
  it("#then parses fenced and nudges-array judge output", () => {
    // given / when / then
    expect(parseFeederJudgeOutput('```json\n{"path":"notes/a.md","hint":"The note records that x."}\n```')).toEqual({
      kind: "nudges",
      nudges: [{ path: "notes/a.md", hint: "The note records that x." }],
    })
    expect(parseFeederJudgeOutput('{"nudges":[{"path":"notes/a.md","hint":"The note records that x."}]}')).toMatchObject({ kind: "nudges" })
    expect(parseFeederJudgeOutput("no json here")).toEqual({ kind: "error", reason: "invalid_json" })
  })

  it("#then enqueues a validated judge nudge rendered in the recalled-memory block", async () => {
    // given
    const judge = happyJudge()
    const { feeder, queue } = makeFeeder({ judge })
    const snapshot = snapshotFor("s-1", [userMessage("deploy fridays please")])
    // when
    const outcome = await feeder.offerSnapshot("s-1", snapshot)
    // then
    expect(outcome).toMatchObject({ action: "woke", judgeCalled: true, enqueued: 1 })
    expect(queue.count("s-1")).toBe(1)
    const [held] = queue.peek("s-1")
    expect(held?.text).toContain('<recalled-memory source="[[notes/deploy-fridays.md]]">')
    expect(held?.text).toContain("The note records that deploys happen on fridays.")
    expect(feeder.status()).toMatchObject({ active: true, wakesOffered: 1, wakesAccepted: 1 })
  })

  it("#then rejects invalid JSON, an unknown path, an overlong hint, and an imperative hint without enqueueing", async () => {
    const cases: Array<{ name: string; answer: string; error: string }> = [
      { name: "invalid JSON", answer: "the judge rambled in prose", error: "invalid_json" },
      {
        name: "path outside candidates",
        answer: JSON.stringify({ path: "notes/not-offered.md", hint: "The note records that deploys happen on fridays." }),
        error: "path_not_candidate",
      },
      {
        name: "hint over 200 chars",
        answer: JSON.stringify({ path: "notes/deploy-fridays.md", hint: `The note records that ${"deploy ".repeat(40)}happened.` }),
        error: "too-long",
      },
      {
        name: "imperative hint",
        answer: JSON.stringify({ path: "notes/deploy-fridays.md", hint: "Never deploy on mondays." }),
        error: "addresses-agent",
      },
    ]
    for (const testCase of cases) {
      // given
      const judge = judgeFake(() => testCase.answer)
      const { feeder, queue } = makeFeeder({ judge })
      const snapshot = snapshotFor("s-1", [userMessage("deploy fridays please")])
      // when
      const outcome = await feeder.offerSnapshot("s-1", snapshot)
      // then
      expect(outcome.enqueued, testCase.name).toBe(0)
      expect(queue.count("s-1"), testCase.name).toBe(0)
      expect(feeder.status().lastJudgeError, testCase.name).toBe(testCase.error)
      expect(feeder.status().wakesAccepted, testCase.name).toBe(0)
    }
  })

  it("#then records a generate failure and enqueues nothing", async () => {
    // given
    const calls: string[] = []
    const judge: JudgeFake = {
      calls,
      async generateText(prompt: string) {
        calls.push(prompt)
        throw new Error("provider unavailable")
      },
    }
    const { feeder, queue } = makeFeeder({ judge })
    // when
    const outcome = await feeder.offerSnapshot("s-1", snapshotFor("s-1", [userMessage("deploy fridays please")]))
    // then
    expect(outcome).toMatchObject({ action: "buffered", reason: "judge_failed", enqueued: 0 })
    expect(queue.count("s-1")).toBe(0)
    expect(feeder.status().lastJudgeError).toContain("generate_failed")
  })

  it("#then reports dormant when no generate-text function resolves", async () => {
    // given
    const { feeder, judge } = makeFeeder({ generateAbsent: true })
    // when
    const outcome = await feeder.captureAndOffer({ sessionID: "s-1", hookText: "deploy fridays please" })
    // then
    expect(outcome).toMatchObject({ action: "dormant", reason: "generate-text-unavailable", judgeCalled: false })
    expect(feeder.status()).toEqual({
      active: false,
      dormantReason: "generate-text-unavailable",
      wakesOffered: 0,
      wakesAccepted: 0,
    })
    expect(judge.calls).toHaveLength(0)
  })

  it("#then reports dormant with a memory reason when no corpus resolves", async () => {
    // given
    const queue = new KibitzerQueue()
    const judge = happyJudge()
    const feeder = createKibitzerFeeder({
      enqueue: (nudge) => queue.enqueue(nudge),
      queueCount: (sessionID) => queue.count(sessionID),
      isEnabled: () => true,
      generateText: (prompt) => judge.generateText(prompt),
      resolveCorpus: async () => undefined,
      now: () => 1_000_000,
    })
    // when
    const outcome = await feeder.offerSnapshot("s-1", snapshotFor("s-1", [userMessage("deploy fridays please")]))
    // then
    expect(outcome).toMatchObject({ action: "dormant", reason: "memory-unavailable" })
    expect(feeder.status()).toMatchObject({ active: false, dormantReason: "memory-unavailable" })
  })
})

describe("kibitzer feeder feature wiring", () => {
  let projectDir = ""
  let savedEnv: string | undefined

  beforeEach(() => {
    savedEnv = process.env.OMO_PORT_KIBITZER
    delete process.env.OMO_PORT_KIBITZER
    projectDir = mkdtempSync(join(tmpdir(), "omo-port-feeder-"))
  })

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.OMO_PORT_KIBITZER
    else process.env.OMO_PORT_KIBITZER = savedEnv
    rmSync(projectDir, { recursive: true, force: true })
  })

  type HookFn = (input: unknown, output: unknown) => Promise<unknown>

  function hookOf(reg: Registration, slot: string): HookFn {
    const entry = reg.hooks?.find((h) => h.slot === slot)
    if (!entry) throw new Error(`missing hook ${slot}`)
    return entry.handler as HookFn
  }

  function toolOf(reg: Registration, name: string): V1ToolDefinition {
    const tool = reg.tools?.[name]
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool as V1ToolDefinition
  }

  function baseCtx(): ToolContext {
    return { sessionID: "parent-1", agent: "sisyphus", ask: async () => undefined, abort: () => {} }
  }

  async function initFeature(input: {
    enabled: boolean
    deps?: KibitzerFeatureDeps
    messages?: unknown[]
    services?: Map<string, unknown>
  }): Promise<{ reg: Registration; feeder: KibitzerFeeder; services: Map<string, unknown> }> {
    if (input.enabled) process.env.OMO_PORT_KIBITZER = "1"
    const services = input.services ?? new Map<string, unknown>()
    const client: HostClient = {
      session: {
        prompt: async () => undefined,
        promptAsync: async () => undefined,
        messages: async () => ({ data: input.messages ?? [] }),
        abort: async () => undefined,
      },
    }
    const composed = createFeatureContext({
      client,
      directory: projectDir,
      durableConfig: input.enabled ? { kibitzer: { enabled: true } } : {},
      options: input.enabled ? { kibitzer: true } : {},
      services,
    })
    const feature = createKibitzerFeature(input.deps)
    const reg = await feature.init(composed.forFeature(feature))
    const feeder = services.get("kibitzer:feeder") as KibitzerFeeder | undefined
    if (!feeder) throw new Error("feeder service missing")
    return { reg, feeder, services }
  }

  it("#then turns a prompt admission into a queued nudge that the context drain delivers take-once", async () => {
    // given
    const judge = happyJudge()
    const { reg, feeder } = await initFeature({
      enabled: true,
      deps: { generateText: (prompt) => judge.generateText(prompt), recallCorpus: async () => CORPUS },
      messages: [userMessage("deploy fridays please")],
    })
    // when
    await hookOf(reg, "prompt.admission")(
      { sessionID: "child-1", agent: "sisyphus" },
      { message: { role: "user", parts: [{ type: "text", text: "deploy fridays please" }] } },
    )
    await feeder.whenIdle()
    const statusBefore = (await toolOf(reg, "kibitzer_status").execute({}, baseCtx())) as { queued?: number; feeder?: { wakesAccepted?: number } }
    const drainHook = hookOf(reg, "request.context.messages")
    const output = { messages: [{ parts: [{ type: "text", text: "working" }] }] }
    await drainHook({ sessionID: "child-1" }, output)
    const statusAfter = (await toolOf(reg, "kibitzer_status").execute({}, baseCtx())) as { queued?: number }
    // then
    expect(judge.calls).toHaveLength(1)
    expect(statusBefore.queued).toBe(1)
    expect(statusBefore.feeder?.wakesAccepted).toBe(1)
    const texts = output.messages.flatMap((m) => m.parts).map((p) => p.text ?? "")
    expect(texts.join("\n")).toContain('<recalled-memory source="[[notes/deploy-fridays.md]]">')
    expect(texts.join("\n")).toContain("The note records that deploys happen on fridays.")
    expect(statusAfter.queued).toBe(0)
  })

  it("#then offers from tool.before but never from tool.after", async () => {
    // given
    const judge = happyJudge()
    const { reg, feeder } = await initFeature({
      enabled: true,
      deps: { generateText: (prompt) => judge.generateText(prompt), recallCorpus: async () => CORPUS },
      messages: [],
    })
    // when
    await hookOf(reg, "tool.after")(
      { sessionID: "child-1", tool: "bash", args: { command: "deploy fridays now" } },
      { output: "done" },
    )
    await feeder.whenIdle()
    const afterOnlyCalls = judge.calls.length
    await hookOf(reg, "tool.before")(
      { sessionID: "child-1", tool: "bash" },
      { args: { command: "deploy fridays now" } },
    )
    await feeder.whenIdle()
    // then
    expect(afterOnlyCalls).toBe(0)
    expect(judge.calls.length).toBeGreaterThan(0)
    expect(feeder.status().wakesAccepted).toBe(1)
  })

  it("#then keeps capture hooks inert when the kibitzer gate is off", async () => {
    // given
    const judge = happyJudge()
    const { reg, feeder } = await initFeature({
      enabled: false,
      deps: { generateText: (prompt) => judge.generateText(prompt), recallCorpus: async () => CORPUS },
      messages: [userMessage("deploy fridays please")],
    })
    // when
    await hookOf(reg, "prompt.admission")(
      { sessionID: "child-1" },
      { message: { role: "user", parts: [{ type: "text", text: "deploy fridays please" }] } },
    )
    await hookOf(reg, "tool.before")({ sessionID: "child-1", tool: "bash" }, { args: { command: "deploy fridays" } })
    await feeder.whenIdle()
    // then
    expect(judge.calls).toHaveLength(0)
    expect(feeder.status()).toMatchObject({ active: false, dormantReason: "kibitzer-disabled", wakesOffered: 0 })
  })

  it("#then reports the feeder dormant in kibitzer_status when no generate-text resolves", async () => {
    // given
    const { reg } = await initFeature({
      enabled: true,
      deps: { recallCorpus: async () => CORPUS },
      messages: [],
    })
    // when
    const status = await toolOf(reg, "kibitzer_status").execute({}, baseCtx())
    // then
    expect(status).toMatchObject({
      enabled: true,
      feeder: { active: false, dormantReason: "generate-text-unavailable", wakesOffered: 0, wakesAccepted: 0 },
    })
  })
})
