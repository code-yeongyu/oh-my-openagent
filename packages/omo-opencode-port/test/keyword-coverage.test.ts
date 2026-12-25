// given / when / then
// Full keyword coverage matrix through both delivery paths:
// - A/B/D: V1 chat.message handler (prompt.admission slot) appends parts.
// - C: V2 prompt hook folds appended parts into prompt.text (v2-adapter.ts).
// MODE_PROMPTS and KEYWORDS are not exported from keyword-modes.ts, so the
// small-mode expected strings below are literal copies of MODE_PROMPTS
// (keyword-modes.ts:13-18). Ultrawork and mass-ulw identities are asserted
// against their exported loaders instead.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { HostClient } from "../src/kernel/host-types.ts"
import type { FeatureContext, PromptGatePort } from "../src/kernel/micro-feature.ts"
import { MicroFeatureRegistry } from "../src/kernel/composer.ts"
import { createV2PluginDef, type V2Context } from "../src/kernel/v2-adapter.ts"
import {
  createKeywordModesFeature,
  detectKeywords,
  loadMassUlwDirective,
  type KeywordMode,
  type KeywordModesDeps,
} from "../src/features/keyword-modes.ts"
import { loadUltraworkPrompt } from "../src/prompts/ultrawork-prompts.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

const SEARCH_PROMPT = "[search-mode] Search broadly before answering. Gather primary sources and cite file paths, URLs, or other concrete evidence for every claim."
const ANALYZE_PROMPT = "[analyze-mode] Analyze deeply before answering. Break the problem into parts, weigh evidence and trade-offs, and state findings with supporting evidence."
const TEAM_PROMPT = "[team-mode] Team mode: coordinate parallel lanes, delegate independent work, and synthesize the lanes into one verified result."
const HYPERPLAN_PROMPT = "[hyperplan-mode] Hyperplan mode: stress-test the plan adversarially, surface weak assumptions and blind spots, then produce a defensible plan."

const MASS_ASSET_PATH = join(dirname(fileURLToPath(import.meta.url)), "../assets/skills/mass-ulw/SKILL.md")

function directiveFor(mode: KeywordMode): string {
  if (mode === "ultrawork") return loadUltraworkPrompt()
  if (mode === "mass-ulw") return loadMassUlwDirective()
  if (mode === "search") return SEARCH_PROMPT
  if (mode === "analyze") return ANALYZE_PROMPT
  if (mode === "team") return TEAM_PROMPT
  return HYPERPLAN_PROMPT
}

// --- V1 harness (minimal copy of the pattern in test/keyword-modes.test.ts) ---

type Handler = (...args: unknown[]) => Promise<unknown>
type Part = { type: string; text: string; synthetic?: boolean }
type InjectCall = { sessionID: string; role?: "system" | "user"; text: string; marker?: string; source: string }

function fakeInjector(): PromptGatePort & { calls: InjectCall[] } {
  const calls: InjectCall[] = []
  return {
    calls,
    async inject(input) { calls.push(input); return { status: "dispatched" } },
    async isActive() { return false },
  }
}

function fakeFeatureCtx(injector: PromptGatePort, logs?: Array<[string, Record<string, unknown> | undefined]>): FeatureContext {
  const store = new Map<string, unknown>()
  const client: HostClient = createFakeHost()
  return {
    log: (msg, meta) => { logs?.push([msg, meta]) },
    location: { directory: "/tmp/keyword-coverage-test", worktree: "/tmp/keyword-coverage-test" },
    options: {},
    config: {},
    client,
    storage: {
      async get(key) { return store.get(key) },
      async set(key, value) { store.set(key, value) },
      async delete(key) { store.delete(key) },
    },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp/keyword-coverage-test" },
    injector,
    services: new Map(),
    deferStartupWork: () => undefined,
  }
}

function handlerFrom(registration: { hooks?: Array<{ slot: string; handler: unknown }> }, slot: string): Handler {
  const hook = registration.hooks?.find((h) => h.slot === slot)
  if (!hook) throw new Error(`no hook registered for slot ${slot}`)
  return hook.handler as Handler
}

async function makeV1(deps: KeywordModesDeps = {}) {
  const injector = fakeInjector()
  const logs: Array<[string, Record<string, unknown> | undefined]> = []
  const registration = await createKeywordModesFeature(deps).init(fakeFeatureCtx(injector, logs))
  return { handler: handlerFrom(registration, "prompt.admission"), injector, logs }
}

async function runV1(
  handler: Handler,
  text: string,
  sessionID = "s1",
  opts: { role?: string; synthetic?: boolean } = {},
): Promise<Part[]> {
  const part: Part = opts.synthetic ? { type: "text", text, synthetic: true } : { type: "text", text }
  const parts: Part[] = [part]
  await handler({ sessionID }, { message: { role: opts.role ?? "user", parts } })
  return parts
}

// --- V2 harness (minimal copy of the pattern in test/v2-hooks.test.ts) ---

type HookCb = (input: Record<string, unknown>) => Promise<void>

function fakeV2Ctx() {
  const hooks = new Map<string, HookCb>()
  const gatePrompts: Array<Record<string, unknown>> = []
  const ctx: V2Context = {
    location: { directory: "/tmp" },
    options: {},
    session: {
      prompt: async (input) => { gatePrompts.push(input); return {} },
      hook: async (name: string, cb: HookCb) => {
        hooks.set(name, cb)
        return { dispose() {} }
      },
    },
    tool: {
      async transform(cb) {
        cb({ namespace() {}, add() {} })
        return { dispose() {} }
      },
    },
  }
  return { ctx, hooks, gatePrompts }
}

async function setupV2(fake: ReturnType<typeof fakeV2Ctx>) {
  const def = createV2PluginDef({
    id: "omo-opencode-port",
    registry: new MicroFeatureRegistry([createKeywordModesFeature()]),
    announce: () => undefined,
    options: {},
    durableConfig: {},
  })
  return def.setup(fake.ctx)
}

async function runV2Prompt(text: string, sessionID: string): Promise<{ folded: string; gateCount: number }> {
  const fake = fakeV2Ctx()
  const cleanup = await setupV2(fake)
  try {
    const hook = fake.hooks.get("prompt")
    if (!hook) throw new Error("prompt hook was not bridged by V2 setup")
    const promptInput: Record<string, unknown> = { sessionID, messageID: "msg-1", prompt: { text }, delivery: "prompt" }
    await hook(promptInput)
    return { folded: String((promptInput["prompt"] as Record<string, unknown>)["text"]), gateCount: fake.gatePrompts.length }
  } finally {
    await cleanup()
  }
}

// --- Shared positive cases (A and C). appends is the handler-level append
// list: for mass-ulw triggers detectKeywords also matches "ulw", but the
// handler suppresses the plain ultrawork append (keyword-modes.ts:212). ---

const POSITIVE_CASES: Array<{ text: string; appends: KeywordMode[] }> = [
  { text: "ulw ping", appends: ["ultrawork"] },
  { text: "ULTRAWORK do it", appends: ["ultrawork"] },
  { text: "mass-ulw build x", appends: ["mass-ulw"] },
  { text: "mass ulw build x", appends: ["mass-ulw"] },
  { text: "please search for auth docs", appends: ["search"] },
  { text: "analyze this failure", appends: ["analyze"] },
  { text: "analyse this", appends: ["analyze"] },
  { text: "team: split the work", appends: ["team"] },
  { text: "hyperplan the roadmap", appends: ["hyperplan"] },
]

describe("A. V1 path: chat.message handler appended part identity", () => {
  for (const c of POSITIVE_CASES) {
    test(`#given "${c.text}" #when the V1 handler runs #then appended parts are exactly ${c.appends.join(",")}`, async () => {
      // given
      const { handler, injector } = await makeV1()
      // when
      const parts = await runV1(handler, c.text)
      // then
      expect(injector.calls).toHaveLength(0)
      expect(parts[0]).toEqual({ type: "text", text: c.text })
      expect(parts.length).toBe(1 + c.appends.length)
      expect(parts.slice(1).map((p) => p.text)).toEqual(c.appends.map(directiveFor))
      for (const appended of parts.slice(1)) {
        expect(appended.type).toBe("text")
        expect(appended.synthetic).toBe(true)
      }
    })
  }

  test("#given mass-ulw text #when the V1 handler runs #then the appended part equals the staged asset file read dynamically", async () => {
    // given
    const { handler, injector } = await makeV1()
    const assetText = readFileSync(MASS_ASSET_PATH, "utf8")
    // when
    const parts = await runV1(handler, "mass-ulw build x")
    // then loader output and appended part are both byte-equal to the asset
    expect(loadMassUlwDirective()).toBe(assetText)
    expect(parts).toHaveLength(2)
    expect(parts[1]?.text).toBe(assetText)
    expect(parts[1]?.text).not.toBe(loadUltraworkPrompt())
    expect(injector.calls).toHaveLength(0)
  })

  test("#given combined ulw + search #when the V1 handler runs #then two parts append in ultrawork, search order", async () => {
    // given
    const { handler, injector } = await makeV1()
    // when
    const parts = await runV1(handler, "ulw + search")
    // then order follows KEYWORDS order (keyword-modes.ts:19-26), not text order beyond that
    expect(parts).toHaveLength(3)
    expect(parts[1]?.text).toBe(loadUltraworkPrompt())
    expect(parts[2]?.text).toBe(SEARCH_PROMPT)
    expect(injector.calls).toHaveLength(0)
  })

  test("#given the same keyword twice in one message and again in a second message #when both run in one session #then only one append per mode total", async () => {
    // given
    const { handler, injector } = await makeV1()
    // when: twice (thrice) in one message
    const first = await runV1(handler, "ulw ulw ulw ping", "s-dedupe")
    // then exactly one ultrawork append
    expect(first).toHaveLength(2)
    expect(first[1]?.text).toBe(loadUltraworkPrompt())
    // when: second message, same session, fresh parts array
    const second = await runV1(handler, "ulw again please", "s-dedupe")
    // then dedupe marker (keyword:<session>:<mode>) blocks the re-append
    expect(second).toEqual([{ type: "text", text: "ulw again please" }])
    // when: a different session triggers the same keyword
    const third = await runV1(handler, "ulw in a new session", "s-dedupe-other")
    // then the marker is per-session, so this session appends once
    expect(third).toHaveLength(2)
    expect(third[1]?.text).toBe(loadUltraworkPrompt())
    expect(injector.calls).toHaveLength(0)
  })
})

describe("B. Negatives: no append through the V1 handler", () => {
  const NEGATIVE_CASES: Array<{ label: string; text: string; role?: string; synthetic?: boolean }> = [
    { label: "quoted keyword", text: '"ulw ping"' },
    { label: "quoted search keyword", text: 'she said "search for auth docs" and left' },
    { label: "fenced code keyword", text: "```\nulw ping\n```" },
    { label: "negated don't ulw", text: "don't ulw this" },
    { label: "negated no search needed", text: "no search needed" },
    { label: "assistant-role message", text: "ulw ping", role: "assistant" },
    { label: "keyword inside longer unrelated word (researching)", text: "researching the auth docs" },
    { label: "keyword inside longer unrelated word (searching)", text: "searching for auth docs" },
    { label: "synthetic part echo", text: "ulw ping", synthetic: true },
  ]

  for (const c of NEGATIVE_CASES) {
    test(`#given ${c.label} #when the V1 handler runs #then nothing appends and the gate is unused`, async () => {
      // given
      const { handler, injector } = await makeV1()
      // when
      const parts = await runV1(handler, c.text, "s-neg", { role: c.role, synthetic: c.synthetic })
      // then parts array is untouched (still only the original part)
      expect(parts).toHaveLength(1)
      expect(parts[0]?.text).toBe(c.text)
      expect(injector.calls).toHaveLength(0)
    })
  }

  test("#given researching/searching/teamwork #when detectKeywords runs #then documented actual behavior is no match (word boundaries at keyword-modes.ts:89)", () => {
    // given / when: \b(?:search)\b needs a boundary before "search"; in
    // "researching" a word character precedes the embedded "search" and
    // "searching" has "ing" after it, so neither matches. Asserted as-is.
    expect(detectKeywords("researching the auth docs")).toEqual([])
    expect(detectKeywords("searching for auth docs")).toEqual([])
    expect(detectKeywords("teamwork makes the dream work")).toEqual([])
    expect(detectKeywords("hyperplanning session")).toEqual([])
  })

  test("#given a following unquoted keyword after a quoted one #when the V1 handler runs #then only the unquoted mode appends", async () => {
    // Documented quirk (actual behavior, not the intended one): a keyword
    // immediately after a closing quote is also suppressed, because the
    // prev-character check at keyword-modes.ts:62-63 cannot tell a closing
    // quote from an opening one. A sentence period separates the spans.
    expect(detectKeywords('"search" ulw ping')).toEqual([])
    // given
    const { handler } = await makeV1()
    // when
    const parts = await runV1(handler, '"search". ulw ping', "s-mixed")
    // then quoted search is suppressed, unquoted ulw still arms
    expect(parts).toHaveLength(2)
    expect(parts[1]?.text).toBe(loadUltraworkPrompt())
  })
})

describe("C. V2 bridge path: prompt hook folds the directive into prompt.text", () => {
  for (const c of POSITIVE_CASES) {
    test(`#given "${c.text}" #when the V2 prompt hook runs #then prompt.text contains ${c.appends.join(",")} and gatePrompts stays empty`, async () => {
      // when
      const { folded, gateCount } = await runV2Prompt(c.text, "ses-v2-positive")
      // then
      expect(gateCount).toBe(0)
      expect(folded.startsWith(c.text)).toBe(true)
      for (const mode of c.appends) expect(folded).toContain(directiveFor(mode))
      if (c.appends.includes("mass-ulw")) expect(folded).not.toContain(loadUltraworkPrompt())
    })
  }

  test("#given combined ulw + search #when the V2 prompt hook runs #then both directives fold in order and gatePrompts stays empty", async () => {
    // when
    const { folded, gateCount } = await runV2Prompt("ulw + search", "ses-v2-combined")
    // then
    expect(gateCount).toBe(0)
    const ultraAt = folded.indexOf(loadUltraworkPrompt())
    const searchAt = folded.indexOf(SEARCH_PROMPT)
    expect(ultraAt).toBeGreaterThan(folded.indexOf("ulw + search"))
    expect(searchAt).toBeGreaterThan(ultraAt)
  })

  test("#given the same trigger twice in one V2 session #when the prompt hook runs twice #then the second prompt folds nothing and a new session folds again", async () => {
    // given
    const fake = fakeV2Ctx()
    const cleanup = await setupV2(fake)
    let foldedFirst = ""
    let foldedSecond = ""
    let foldedThird = ""
    try {
      const hook = fake.hooks.get("prompt")
      if (!hook) throw new Error("prompt hook was not bridged by V2 setup")
      const first: Record<string, unknown> = { sessionID: "ses-v2-dedupe", messageID: "m1", prompt: { text: "ulw ping" } }
      await hook(first)
      foldedFirst = String((first["prompt"] as Record<string, unknown>)["text"])
      const second: Record<string, unknown> = { sessionID: "ses-v2-dedupe", messageID: "m2", prompt: { text: "ulw again" } }
      await hook(second)
      foldedSecond = String((second["prompt"] as Record<string, unknown>)["text"])
      const third: Record<string, unknown> = { sessionID: "ses-v2-dedupe-other", messageID: "m3", prompt: { text: "ulw new session" } }
      await hook(third)
      foldedThird = String((third["prompt"] as Record<string, unknown>)["text"])
    } finally {
      await cleanup()
    }
    // then
    expect(foldedFirst).toContain(loadUltraworkPrompt())
    expect(foldedSecond).toBe("ulw again")
    expect(foldedThird).toContain(loadUltraworkPrompt())
    expect(fake.gatePrompts).toHaveLength(0)
  })

  // Assistant-role and synthetic-part negatives have no V2 expression: the
  // bridge always builds one user text part from prompt.text
  // (v2-adapter.ts:700-701), and role/synthetic filtering lives in the V1
  // extractor (keyword-modes.ts:102-108). Every other negative runs here.
  const V2_NEGATIVE_CASES: Array<{ label: string; text: string }> = [
    { label: "quoted keyword", text: '"ulw ping"' },
    { label: "fenced code keyword", text: "```\nsearch for auth docs\n```" },
    { label: "negated don't ulw", text: "don't ulw this" },
    { label: "negated no search needed", text: "no search needed" },
    { label: "keyword inside longer unrelated word (researching)", text: "researching the auth docs" },
  ]

  for (const c of V2_NEGATIVE_CASES) {
    test(`#given ${c.label} #when the V2 prompt hook runs #then prompt.text is unchanged and gatePrompts stays empty`, async () => {
      // when
      const { folded, gateCount } = await runV2Prompt(c.text, "ses-v2-negative")
      // then
      expect(folded).toBe(c.text)
      expect(gateCount).toBe(0)
    })
  }
})

describe("D. Loader failure", () => {
  test("#given a throwing ultrawork loader #when the V1 handler runs #then no ultrawork appends, the failure logs, and search in the same message still appends", async () => {
    // given: the injectable seam is KeywordModesDeps.loadUltraworkPrompt
    const { handler, injector, logs } = await makeV1({
      loadUltraworkPrompt: () => { throw new Error("ultrawork prompt missing") },
    })
    // when
    const parts = await runV1(handler, "please use ultrawork and search", "s-loader-fail")
    // then only the search directive appended; gate unused
    expect(parts).toHaveLength(2)
    expect(parts[1]?.text).toBe(SEARCH_PROMPT)
    expect(parts.map((p) => p.text)).not.toContain(loadUltraworkPrompt())
    expect(injector.calls).toHaveLength(0)
    expect(logs).toContainEqual([
      "keyword-modes: ultrawork prompt loader failed; ultrawork mode not armed",
      { error: "ultrawork prompt missing" },
    ])
  })

  test("#given an ultrawork loader that throws once then succeeds #when the handler runs again in the same session #then the failure was not cached or armed and the retry appends", async () => {
    // given
    let loaderCalls = 0
    const { handler } = await makeV1({
      loadUltraworkPrompt: () => {
        loaderCalls += 1
        if (loaderCalls === 1) throw new Error("staged assets not ready yet")
        return "ULTRA-SENTINEL"
      },
    })
    // when: first message fails the loader; search still appends
    const first = await runV1(handler, "ulw and search", "s-loader-retry")
    // then
    expect(first).toHaveLength(2)
    expect(first[1]?.text).toBe(SEARCH_PROMPT)
    expect(loaderCalls).toBe(1)
    // when: second message in the same session, loader now succeeds
    const second = await runV1(handler, "ulw again", "s-loader-retry")
    // then the mode was not armed by the failed attempt, so it appends now
    expect(second).toHaveLength(2)
    expect(second[1]?.text).toBe("ULTRA-SENTINEL")
    expect(loaderCalls).toBe(2)
    // when: third message in the same session
    const third = await runV1(handler, "ulw a third time", "s-loader-retry")
    // then armed and cached: no append, loader not called again
    expect(third).toEqual([{ type: "text", text: "ulw a third time" }])
    expect(loaderCalls).toBe(2)
  })

  // Missing mass-ulw file simulation: no seam exists. KeywordModesDeps
  // (keyword-modes.ts:9-12) exposes only loadUltraworkPrompt, and the
  // handler's resolveMassUlw (keyword-modes.ts:169-183) calls the exported
  // loadMassUlwDirective() directly. That loader reads fixed candidate
  // paths relative to its own module (keyword-modes.ts:72-83) and reads no
  // env var or HOME, so pointing HOME/assets away cannot simulate a miss,
  // and a throw-path test would need a src seam this test must not add.
  // What is pin-able at the real boundary: loader output is byte-equal to
  // the staged asset it is supposed to read.
  test("#given no injectable mass-ulw loader seam #when loadMassUlwDirective runs #then it returns the staged asset file content exactly (missing-file branch noted above, not simulated)", () => {
    // given / when
    const loaded = loadMassUlwDirective()
    // then byte equality between the two real artifacts (loader vs asset)
    expect(loaded).toBe(readFileSync(MASS_ASSET_PATH, "utf8"))
    expect(loaded).toContain("mass-ulw")
  })
})
