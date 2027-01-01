import { expect, onTestFinished, test } from "bun:test"
import { createHash } from "node:crypto"
import { Value } from "typebox/value"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { FactsPayload, Op } from "@oh-my-opencode/memory-core"
import {
  line,
  parseAgreementProposalsJsonl,
  previewAgreementRecords,
  parseLog,
  projectAgreements,
  validateAgreementSource,
} from "@oh-my-opencode/memory-core"

import { createFactsAgreementTool } from "./facts-agreement-tool"

const message = <K extends "user" | "assistant">(kind: K, id: string) => ({
  kind,
  text: "Use the fixture convention",
  ...(id !== "undated" && { sent_at: "2026-09-30T23:00:00.000Z" }),
  captured_at: "2026-10-01T00:00:00.000Z",
  source_line_id: `${id}:line`,
  source_message_id: id,
})
const payload: FactsPayload = {
  version: 1,
  identity: "fixture",
  today: "2026-10-01",
  knownPeople: [],
  primaryHuman: { slug: "human", aliases: [] },
  agreements: [],
  entries: [
    {
      version: 1,
      identity: "fixture",
      sessionId: "session-a",
      conversationId: "session-a",
      enqueuedAt: "2026-10-01T00:00:00.000Z",
      range: { start_message_id: "u1", end_message_id: "a1", start_line: 0, end_snapshot_line: 9 },
      lead: { ...message("user", "lead"), origin: "person" },
      entries: [
        { ...message("user", "u1"), origin: "person" },
        { ...message("user", "tabs"), origin: "person", text: "Use tabs in C. Use tabs in C#." },
        { ...message("user", "u2"), origin: "person", sent_at: "2026-10-01T00:00:00Z" },
        { ...message("user", "agent"), origin: "agent" },
        { ...message("user", "unknown"), origin: "unknown" },
        message("user", "legacy"),
        { ...message("user", "empty"), origin: "person", text: "" },
        { ...message("user", "blank"), origin: "person", text: " \n " },
        { ...message("user", "relay"), origin: "person", text: "<hc>ok" },
        { ...message("user", "outside"), origin: "person", sender: { id: "external" } },
        { ...message("user", "undated"), origin: "person" },
        message("assistant", "a1"),
      ],
    },
  ],
}
const quote = "Use the fixture convention"
const params = (messageId: string, sessionId = "session-a") => ({
  action: "new" as const,
  about: "fixtures",
  quote,
  applies: "global" as const,
  text: "Use the fixture convention",
  date: "2026-10-01",
  source: { sessionId, messageId },
})

const known = { id: "123456789a", scope: "global", text: "Wait for approval", by: "agent", n: 0 } as const

async function fixture(
  agreements: FactsPayload["agreements"] = [],
  onFailure?: (reason: string) => void,
  history?: readonly Op[],
) {
  const root = await mkdtemp(join(tmpdir(), "agreement-source-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const extractionPath = join(root, "agreements.jsonl")
  const input = {
    extractionPath,
    capacity: {
      ops: history ?? agreements.map((item) => ({ ...item, op: "seen" as const, t: 0 })),
      picture: undefined,
      policy: { needsHumanThreshold: 3, maxItems: 128 },
    },
    payload: { ...payload, agreements },
    onFailure,
  }
  return { tool: createFactsAgreementTool(input), extractionPath }
}

test("record_agreement binds only a user message in the actual payload", async () => {
  const { tool, extractionPath } = await fixture()
  expect((await tool.execute("tool-1", params("u1"))).isError).not.toBe(true)
  expect(JSON.parse((await readFile(extractionPath, "utf8")).trim()).source).toEqual({
    sessionId: "session-a",
    messageId: "u1",
  })
})

test("only the person can supply a rule or a breach and a refused source leaves the run active", async () => {
  // given
  const failures: string[] = []
  const { tool, extractionPath } = await fixture([known], (reason) => failures.push(reason))
  // when
  for (const id of ["agent", "relay", "empty", "blank"]) {
    const rule = params(id)
    const breach = { action: "broken", quote, id: known.id, date: rule.date, source: rule.source } as const
    for (const call of [rule, breach]) {
      const response = await tool.execute(id, call)
      expect(response.isError).toBe(true)
      expect(JSON.stringify(response.content)).toMatch(/program|quote/i)
    }
  }
  const accepted = await tool.execute("typed", params("u1"))
  // then
  expect(accepted.isError).not.toBe(true)
  expect(failures).toEqual([])
  expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(params("u1"))
})

test("assistant messages, lead context and foreign sessions cannot supply event identity", async () => {
  const { tool } = await fixture()
  for (const candidate of [params("a1"), params("lead"), params("missing"), params("u1", "foreign")]) {
    expect((await tool.execute("tool-1", candidate)).isError).toBe(true)
  }
})

test("the same source check applies to a proposed retirement", () => {
  // given
  const retirement = (id: string) => ({ action: "propose-retire", source: params(id).source })
  // when / then
  expect(() => validateAgreementSource(retirement("agent"), payload)).toThrow()
  expect(() => validateAgreementSource(retirement("outside"), payload)).toThrow()
  expect(() => validateAgreementSource(retirement("u1"), payload)).not.toThrow()
})

test("source validation identifies the actual failing record index", () => {
  expect(() => validateAgreementSource(params("missing"), payload, 2)).toThrow(/record 3:/)
  const { source: _source, ...unsourced } = params("u1")
  expect(() => validateAgreementSource(unsourced, { ...payload, agreementEventVersion: 1 }, 1)).toThrow(/record 2:/)
  expect(() => validateAgreementSource(unsourced, payload)).toThrow(/record 1:/)
})

test("#given a new rule with a stray id #when resent concurrently without it #then only the rule without the stray id is written", async () => {
  const { tool, extractionPath } = await fixture([known])
  const rule = params("u1")
  const results = await Promise.all([
    tool.execute("first", { ...rule, id: "0000000000" }),
    tool.execute("retry", { ...rule, source: { messageId: "u1", sessionId: "session-a" } }),
    tool.execute("empty", { ...rule, id: "" }),
  ])
  expect(results.every((r) => !r.isError)).toBe(true)
  expect(
    (await readFile(extractionPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([rule])
})

test("#given a breach #when a resend changes only applies #then it records one event with the id alone", async () => {
  const { tool, extractionPath } = await fixture([known])
  const { date, source } = params("u1")
  const breach = {
    action: "broken",
    quote,
    id: known.id,
    date,
    source,
    text: "Always wait for explicit approval",
  } as const
  expect((await tool.execute("first", { ...breach, applies: "project" })).isError).not.toBe(true)
  expect((await tool.execute("retry", { ...breach, applies: "global" })).isError).not.toBe(true)
  expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual({
    action: "broken",
    quote,
    id: known.id,
    date,
    source,
  })
})

for (const action of ["new", "broken"] as const) {
  test(`#given a new call naming an existing rule #when clarified as ${action} #then only the clarification is written`, async () => {
    const failures: string[] = []
    const { tool, extractionPath } = await fixture([known], (reason) => failures.push(reason))
    const rule = params("u1")
    const ambiguous = await tool.execute("ambiguous", { ...rule, id: known.id })
    expect(ambiguous.isError).toBe(true)
    const reply = JSON.stringify(ambiguous.content)
    expect(reply).toContain(known.id)
    expect(reply).toContain(known.text)
    expect(failures).toEqual([])
    const corrected = action === "new" ? rule : { action, quote, id: known.id, source: rule.source, date: rule.date }
    expect((await tool.execute("corrected", corrected)).isError).not.toBe(true)
    expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(corrected)
  })
}

test("#given a rejected source #when only ignored arguments and key order change #then the same refusal ends the loop", async () => {
  const { tool } = await fixture()
  const rule = params("lead")
  const first = await tool.execute("first", { ...rule, id: "stray" })
  expect(first.isError).toBe(true)
  expect(first.terminate).not.toBe(true)
  const resend = await tool.execute("second", {
    source: { messageId: "lead", sessionId: "session-a" },
    text: rule.text,
    about: rule.about,
    quote,
    date: rule.date,
    applies: rule.applies,
    action: rule.action,
  })
  expect(resend.isError).toBe(true)
  expect(resend.terminate).toBe(true)
})

test("#given a failed append #when the same rule is retried #then a failed write does not stand in for the rule", async () => {
  const { tool, extractionPath } = await fixture()
  await mkdir(extractionPath)
  expect((await tool.execute("first", { ...params("u1"), id: "" })).isError).toBe(true)
  await rm(extractionPath, { recursive: true })
  expect((await tool.execute("retry", { ...params("u1"), id: "" })).isError).not.toBe(true)
  expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(params("u1"))
})

test("#given one open slot #when two distinct rules arrive in a batch #then the second can evict the newly admitted unprotected first rule", async () => {
  // given
  const existing = Array.from({ length: 127 }, (_, i) => ({
    ...known,
    id: String(i).padStart(10, "0"),
    text: `Rule ${i}`,
    n: 1,
  }))
  const { tool, extractionPath } = await fixture(existing)
  // when
  const first = await tool.execute("first", params("u1"))
  const second = await tool.execute("second", {
    ...params("u1"),
    about: "releases",
    text: "Always check the release gate",
  })
  // then
  expect(first.isError).not.toBe(true)
  expect(second.isError).not.toBe(true)
  const rows = (await readFile(extractionPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  expect(rows).toEqual([params("u1"), { ...params("u1"), about: "releases", text: "Always check the release gate" }])
})

test("a proposal requires a reason and a message time that the model cannot set", async () => {
  // given
  const { tool, extractionPath } = await fixture([known])
  const { source, date } = params("u1")
  const proposal = { source, date, action: "propose-retire", quote, id: known.id, reason: "The project ended" } as const
  const forged = { ...proposal, source: { ...source, sentAt: "2030-01-01T00:00:00Z" } }
  // when
  const fake = await tool.execute("forged", forged)
  const missing = await tool.execute("empty", { ...proposal, reason: " " })
  const real = await tool.execute("accepted", proposal)
  // then
  expect(fake.isError).toBe(true)
  expect(missing.isError).toBe(true)
  expect(real.isError).not.toBe(true)
  expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(proposal)
})

test("preview holds a delayed instruction after drop and takes a breach against an evicted id", async () => {
  // given
  const rule = params("u1")
  const id = "2222222222"
  const { tool, extractionPath } = await fixture([], undefined, [
    { op: "add", t: 1, id, text: rule.text + ' [about "fixtures"]', scope: rule.applies },
    { op: "drop", t: Date.parse("2026-09-30T23:30:00Z"), id, keys: [], shown: 0 },
    { op: "seen", t: 1, ...known },
    { op: "evict", t: 2, id: known.id, keys: [] },
  ])
  const breach = { action: "broken", quote, id: known.id, source: rule.source, date: rule.date } as const
  // when
  await tool.execute("late", rule)
  const result = await tool.execute("breach", breach)
  // then
  expect(result.isError).not.toBe(true)
  expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(breach)
})

test("an orphan source or replaced sightings cannot make an unknown breach target valid", async () => {
  // given
  const id = "ffffffffff"
  const first = { ...known, id, op: "seen", t: 0 } as const
  const second = { ...first, text: "Confirm" }
  const digest = (op: Op) => createHash("sha256").update(line(op)).digest("hex")
  const histories: Op[][] = [
    [{ op: "source", id, key: "other", t: 0, speaker: "person" }],
    [
      { ...first, over: digest(second) },
      { ...second, over: digest(first) },
    ],
  ]
  for (const history of histories) {
    const { tool } = await fixture([], undefined, history)
    // when
    const { date, source } = params("u1")
    const result = await tool.execute("unknown", { action: "broken", quote, id, date, source })
    // then
    expect(result.isError).toBe(true)
  }
})

test.each([
  { input: "Check [about us]" },
  { input: "Use [until further notice]" },
  {},
  ...[221, 240].map((n) => ({ repeated: "x".repeat(n) + " [until 2099-01-01]" })),
  { repeated: 'Read [about "two  spaces"]' },
])(
  "a breach keeps count and speaker with optional wording %j",
  async ({ input, repeated }: { input?: string; repeated?: string }) => {
    // given
    const original = repeated ?? 'Confirm [about "publishing"] [except "docs"] [until 2099-01-02]'
    const text = repeated ? repeated + "." : input
    const rule = { ...known, text: original }
    const failures: string[] = []
    const creation = { op: "new", t: 0, key: "first", id: rule.id, text: original, scope: "global" } as const
    const { tool, extractionPath } = await fixture([rule], (failure) => failures.push(failure), [creation])
    const { source, date } = params("u1")
    // when
    const answer = await tool.execute("breach", { action: "broken", quote, source, date, id: rule.id, text })
    // then
    expect(failures).toEqual([])
    expect(answer.isError).not.toBe(true)
    const records = parseAgreementProposalsJsonl(await readFile(extractionPath, "utf8"), payload, () => {
      throw Error("refused breach")
    })
    const picture = `---\ndescription: Rules\n---\n- [global] ${original} <!-- id: ${rule.id}; by: agent; n: 0; log: s -->\n`
    const log = line(creation) + "\n"
    expect(records[0]?.candidate.text).toBeUndefined()
    const result = previewAgreementRecords({ picture, log }, records, { maxItems: 128, needsHumanThreshold: 3 })
    const { ops } = parseLog(result.images?.log ?? "")
    expect(ops.map((o) => o.op)).toEqual(["new", "breach", "source", "used", "used"])
    expect(ops[2]).toMatchObject({ speaker: "person" })
    expect(projectAgreements(ops, { threshold: 3 }).rows[0]).toMatchObject({ n: 1, text: original })
  },
)

test.each(["undated", "unknown", "legacy"])(
  "#given %s evidence #when a rule is proposed #then the person is asked",
  async (id) => {
    const { tool } = await fixture()
    const reply = await tool.execute(id, params(id))
    expect(JSON.stringify(reply.content)).toMatch(/ask/i)
  },
)

test("#given a partner's words #when the tool records them #then the partner can never break the owner's rule", async () => {
  const { tool, extractionPath } = await fixture([known])
  const rule = params("outside")
  const reply = await tool.execute("partner", rule)
  const breach = await tool.execute("mine", {
    action: "broken",
    quote,
    id: known.id,
    source: rule.source,
    date: rule.date,
  })
  expect(JSON.stringify(reply.content)).toMatch(/kept/i)
  expect(JSON.stringify(breach.content)).toMatch(/speaker/i)
  expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(rule)
})

test("#given a full list #when another quote supports the same rule #then the answer still names the rule", async () => {
  // given
  const full = Array.from({ length: 128 }, (_, i) => ({
    ...known,
    id: String(i).padStart(10, "0"),
    text: "Rule " + i,
    n: 1,
  }))
  const rule = params("u1")
  const { tool } = await fixture(full)
  // when
  await tool.execute("first", rule)
  const retried = await tool.execute("second", { ...rule, quote: "fixture convention" })
  // then
  expect(retried.isError).toBe(true)
  expect(JSON.stringify(retried.content)).toContain(rule.text)
})

test.each([
  ["new", "Still wrong"],
  ["broken", "Still wrong"],
  ["new", ""],
  ["broken", "  "],
  ["new", undefined],
  ["broken", undefined],
] as const)(
  "#given a wrong quote for %s #when corrected with %p #then the claim stays closed",
  async (action, correction) => {
    // given
    const { tool, extractionPath } = await fixture([known])
    const rule = params("u1")
    const claim = action === "new" ? rule : { action, id: known.id, date: rule.date, source: rule.source, quote }
    const retry = { ...claim, quote: correction ?? "", except: [], text: rule.text.toUpperCase() }
    if (correction === undefined) {
      Reflect.deleteProperty(retry, "quote")
      expect(Value.Check(tool.parameters, tool.prepareArguments(retry))).toBe(true)
    }
    // when
    const [first, second, third] = await Promise.all([
      tool.execute("one", { ...claim, quote: "Not in this message" }),
      tool.execute("two", retry),
      tool.execute("three", claim),
    ])
    // then
    expect(first.terminate).not.toBe(true)
    expect(second.terminate).toBe(true)
    expect(third.isError).toBe(true)
    expect(third.terminate).toBe(true)
    expect(await Bun.file(extractionPath).exists()).toBe(false)
    expect((await tool.execute("other", { ...rule, text: "Check fixtures" })).isError).not.toBe(true)
  },
)

test("#given a new rule naming a known id #when the writer reads it too #then both ask for a clear action", async () => {
  // given
  const { tool } = await fixture([known])
  const ambiguous = { ...params("u1"), id: known.id }
  const before = { picture: "", log: line({ ...known, op: "seen", t: 0 }) + "\n" }
  const refused: number[] = []
  const records = parseAgreementProposalsJsonl(JSON.stringify(ambiguous), payload, (index) => refused.push(index))
  // when
  const reply = await tool.execute("ambiguous", ambiguous)
  const result = previewAgreementRecords(before, records, { maxItems: 128, needsHumanThreshold: 3 })
  // then
  expect(reply.isError).toBe(true)
  expect(result.images).toBeUndefined()
  expect(refused).toEqual([0])
})

test("#given missing information #when the person is asked #then the answer explains what the extractor can do", async () => {
  // given
  const { tool } = await fixture([known])
  // when
  const replies = await Promise.all([
    tool.execute("subject", { ...params("u1"), about: undefined }),
    tool.execute("conflict", { ...params("u1"), conflicts_with: known.id }),
    tool.execute("speaker", params("unknown")),
  ])
  // then
  expect(JSON.stringify(replies[0]?.content)).toMatch(/subject.*cite/i)
  expect(JSON.stringify(replies[1]?.content)).toMatch(/conflict.*skip/i)
  expect(JSON.stringify(replies[2]?.content)).toMatch(/speaker.*skip/i)
})

test("#given a concurrent copy of a new rule #when the next proposal replaces it #then the writer retires the copy", async () => {
  // given
  const { tool, extractionPath } = await fixture()
  const rule = params("u1")
  const first = await tool.execute("rule", rule)
  const replaces = JSON.stringify(first.content).match(/[0-9a-f]{10}/)?.[0]
  if (!replaces) throw Error("Missing provisional id")
  const change = { ...params("u2"), replaces, text: "Check the fixture twice" }
  await tool.execute("change", change)
  const log =
    line({
      op: "new",
      scope: "global",
      id: known.id,
      text: rule.text + ' [about "fixtures"]',
      t: 1,
      key: '["other",1]',
    }) + "\n"
  const records = parseAgreementProposalsJsonl(await readFile(extractionPath, "utf8"), payload, () => {
    throw Error("proposal refused")
  })
  // when
  const result = previewAgreementRecords({ picture: "", log }, records, { maxItems: 128, needsHumanThreshold: 3 })
  // then
  expect(records).toHaveLength(2)
  const { ops } = parseLog(result.images?.log ?? "")
  expect(ops.filter((op) => op.op === "retire")).toMatchObject([{ id: known.id }])
  expect(projectAgreements(ops, { threshold: 3 }).rows).toMatchObject([{ text: change.text + ' [about "fixtures"]' }])
})

test.each([{ empty: "" }, { empty: "  " }, { empty: null }, { empty: Array<string>() }])(
  "#given unused fields filled with %j #when the extractor sends a rule #then both readers see only the supplied values",
  async ({ empty }) => {
    // given
    const { tool, extractionPath } = await fixture()
    const rule = params("u1")
    const call = {
      ...rule,
      id: "R6-2",
      reason: empty,
      about_message_id: empty,
      until: empty,
      except: empty,
      replaces: empty,
      conflicts_with: empty,
    }
    // when
    const reply = await tool.execute("rule", call)
    const records = parseAgreementProposalsJsonl(JSON.stringify(call), payload, () => {})
    // then
    expect(Value.Check(tool.parameters, call)).toBe(true)
    expect(reply.isError).not.toBe(true)
    expect(records.map((record) => record.candidate)).toEqual([rule])
    expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(rule)
  },
)

test.each(["replaces", "conflicts_with"])(
  "#given an invented %s #when a rule is proposed #then neither reader guesses a target",
  async (field) => {
    // given
    const { tool, extractionPath } = await fixture([known])
    const refused: number[] = []
    const before = { picture: "", log: line({ ...known, op: "seen", t: 0 }) + "\n" }
    for (const target of ["none", "agreement-none", "0000000000"]) {
      const call = { ...params("u1"), [field]: target }
      // when
      const reply = await tool.execute(target, call)
      const records = parseAgreementProposalsJsonl(JSON.stringify(call), payload, (index) => refused.push(index))
      const result = previewAgreementRecords(before, records, { maxItems: 128, needsHumanThreshold: 3 })
      // then
      expect(reply.isError).toBe(true)
      expect(JSON.stringify(reply.content)).toContain(
        field + " must be an id from agreements; leave it out for a new rule",
      )
      expect(result.images).toBeUndefined()
    }
    expect(refused).toEqual([0, 0, 0])
    expect(await Bun.file(extractionPath).exists()).toBe(false)
  },
)

test("#given a known rule #when a repeat has empty optional fields #then required fields still need values", async () => {
  // given
  const { tool, extractionPath } = await fixture([known])
  const { source, date } = params("u1")
  const repeat = { action: "restate", id: known.id, source, date, quote } as const
  const call = {
    ...repeat,
    text: null,
    about: "",
    except: [],
    applies: "",
    reason: [],
    until: null,
    replaces: "",
    conflicts_with: "",
  }
  // when
  const reply = await tool.execute("repeat", call)
  // then
  expect(Value.Check(tool.parameters, call)).toBe(true)
  expect(reply.isError).not.toBe(true)
  expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(repeat)
  for (const invalid of [
    { ...call, id: null },
    { ...call, quote: " " },
    { ...call, date: "" },
    { ...call, source: null },
    { ...call, action: "propose-retire" },
    { ...params("u1"), text: [] },
    { ...params("u1"), applies: null },
  ])
    expect(parseAgreementProposalsJsonl(JSON.stringify(invalid), payload, () => {})).toEqual([])
})

test("a failed correction for C does not close a rule about C# with the same wording", async () => {
  // given
  const { tool, extractionPath } = await fixture()
  const rule = { ...params("tabs"), text: "Use tabs", about: "C", quote: "Wrong" }
  const other = { ...rule, about: "C#", quote: "Use tabs in C#." }
  // when
  const first = await tool.execute("wrong", rule)
  const retry = await tool.execute("missing", { ...rule, about: " c ", quote: "" })
  const last = await tool.execute("other", other)
  // then
  expect(first.isError).toBe(true)
  expect(retry.terminate).toBe(true)
  expect(last.isError).not.toBe(true)
  expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(other)
})

test("#given an extension with two wrong ids #when a third id arrives #then the claim stays closed", async () => {
  // given
  const { tool } = await fixture([known])
  const extend = (id: string) => tool.execute(id, { ...params("u1"), action: "extend", id })
  // when
  const first = await extend("0000000000")
  const second = await extend("0000000001")
  const third = await extend(known.id)
  // then
  expect(first.isError).toBe(true)
  expect(first.terminate).not.toBe(true)
  expect(second.terminate).toBe(true)
  expect(third.terminate).toBe(true)
})

test("#given a rule removed after extraction #when the parent reads an extension #then it refuses the stale id", async () => {
  // given
  const { tool, extractionPath } = await fixture([{ ...known, text: 'Wait for approval [about "code"]' }])
  const call = { ...params("u1"), action: "extend", id: known.id } as const
  const refused: number[] = []
  // when
  expect((await tool.execute("extend", call)).isError).not.toBe(true)
  const raw = await readFile(extractionPath, "utf8")
  const records = parseAgreementProposalsJsonl(raw, payload, (index) => refused.push(index))
  const result = previewAgreementRecords({ picture: "", log: "" }, records, { maxItems: 128, needsHumanThreshold: 3 })
  // then
  expect(JSON.parse(raw)).toEqual({
    action: "extend",
    id: known.id,
    about: call.about,
    quote,
    source: call.source,
    date: call.date,
  })
  expect(result.images).toBeUndefined()
  expect(refused).toEqual([0])
})

test.each(["restate", "broken", "propose-retire"] as const)(
  "#given a known rule #when %s includes until I say so #then the tool and writer use only the action fields",
  async (action) => {
    // given
    const { tool, extractionPath } = await fixture([known])
    const { source, date } = params("u1")
    const required = {
      action,
      id: known.id,
      quote,
      source,
      date,
      ...(action === "propose-retire" && { reason: "No longer needed" }),
    }
    const call = {
      ...required,
      text: "Wait until I say so",
      until: "until I say so",
      replaces: "wrong",
      about: "wrong",
    }
    // when
    const reply = await tool.execute("action", call)
    const parsed = parseAgreementProposalsJsonl(JSON.stringify(call), payload, () => {})
    // then
    expect(reply.isError).not.toBe(true)
    expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(required)
    expect(parsed.map((p) => p.candidate)).toEqual([required])
    expect(Value.Check(tool.parameters, tool.prepareArguments({ ...call, applies: "wrong", except: "wrong" }))).toBe(
      true,
    )
    if (action === "restate") expect(JSON.stringify(reply.content)).toContain("Repeated")
  },
)

test("#given an extension #when a second answer finds no matter #then the writer keeps the original area and asks", async () => {
  // given
  const text = 'Wait for approval [about "code"]'
  const creation = { op: "new", t: 0, key: "first", id: known.id, text, scope: "global" } as const
  const { tool, extractionPath } = await fixture([{ ...known, text }], undefined, [creation])
  const call = { ...params("u1"), action: "extend", id: known.id, replaces: "wrong", until: "until I say so" } as const
  // when
  const answer = await tool.execute("extend", call)
  expect(answer.isError).not.toBe(true)
  const raw = await readFile(extractionPath, "utf8")
  const records = parseAgreementProposalsJsonl(raw, payload, () => {})
  const result = previewAgreementRecords(
    { picture: "", log: line(creation) + "\n" },
    records.map((record) => ({ ...record, check: "no_target" as const })),
    { maxItems: 128, needsHumanThreshold: 3 },
  )
  // then
  const { ops } = parseLog(result.images?.log ?? "")
  expect(ops).toMatchObject([creation, { op: "refuse", why: "no_target", text: "Wait for approval" }])
})
