import { expect, onTestFinished, test } from "bun:test"
import { createHash } from "node:crypto"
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
    knownIds: new Set(agreements.map((item) => item.id)),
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

test("#given a new rule with a stray id #when resent concurrently without it #then only the canonical record is written", async () => {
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

test("#given a breach #when a resend changes only applies #then it records one event and keeps stronger text", async () => {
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
  expect(JSON.parse(await readFile(extractionPath, "utf8"))).toEqual(breach)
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
  const second = await tool.execute("second", { ...params("u1"), text: "Always check the release gate" })
  // then
  expect(first.isError).not.toBe(true)
  expect(second.isError).not.toBe(true)
  const rows = (await readFile(extractionPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  expect(rows).toEqual([params("u1"), { ...params("u1"), text: "Always check the release gate" }])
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

test.each(["Check [about us]", "Use [until further notice]", undefined])(
  "a breach keeps count and speaker even with optional wording %s",
  async (text) => {
    // given
    const original = 'Confirm [about "publishing"] [except "docs"] [until 2099-01-02]'
    const rule = { ...known, text: original }
    const failures: string[] = []
    const { tool, extractionPath } = await fixture([rule], (failure) => failures.push(failure))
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
    const log = JSON.stringify({ op: "new", t: 0, key: "first", id: rule.id, text: original, scope: "global" }) + "\n"
    const result = previewAgreementRecords({ picture, log }, records, { maxItems: 128, needsHumanThreshold: 3 })
    const { ops } = parseLog(result.images?.log ?? "")
    expect(ops.map((o) => o.op)).toEqual(["new", "breach", "source"])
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
