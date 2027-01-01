import { expect, test } from "bun:test"
import {
  DEFAULT_AGREEMENTS_POLICY as policy,
  line,
  parseAgreementProposalsJsonl,
  previewAgreementRecords,
  type FactsPayload,
  type Op,
} from "@oh-my-opencode/memory-core"
import { projectTranscriptEntries } from "@oh-my-opencode/memory-core"

const date = "2026-12-01"
const source = { sessionId: "s", messageId: "m" }
const quote = "Always label drafts too."
const id = "1234567890"
const rule: Op = { op: "new", id, scope: "global", text: 'Label [about "reports"]', t: 1, key: "old" }
const payload: FactsPayload = {
  version: 1,
  identity: "demo",
  today: date,
  knownPeople: [],
  primaryHuman: { slug: "human", aliases: [] },
  entries: [
    {
      version: 1,
      identity: "demo",
      sessionId: "s",
      conversationId: "s",
      enqueuedAt: date + "T00:00:00Z",
      range: { start_message_id: "m", end_message_id: "m", start_line: 0, end_snapshot_line: 1 },
      entries: projectTranscriptEntries(
        { kind: "user", origin: "person", messageId: "m", text: quote, sent_at: date + "T00:00:00Z" },
        date + "T00:00:00Z",
      ),
    },
  ],
}
test("old proposals remain readable but cannot edit the ledger even with an old approval", () => {
  // given
  const proposals = [
    { action: "extend", id, about: "drafts" },
    { action: "propose-retire", id, reason: "Change" },
    { action: "restate", id },
    { action: "new", replaces: id, text: "Sort", about: "reports", applies: "project" },
  ]
  for (const proposal of proposals) {
    const raw = JSON.stringify({ ...proposal, source, date, quote })
    const records = parseAgreementProposalsJsonl(raw, payload, () => {
      throw Error("unreadable")
    })
    expect(records).toHaveLength(1)
    // when
    const result = previewAgreementRecords(
      { picture: "", log: line(rule) + "\n" },
      records.map((r) => ({ ...r, check: "yes" as const })),
      policy,
    )
    // then
    expect(result.images).toBeUndefined()
  }
})

import { checkAgreements } from "./facts-agreement-check"
import { factsRecordsHash, parseLog, pickAgreementQuestions } from "@oh-my-opencode/memory-core"
async function checked(
  before: Op[],
  after: Op[],
  calls: object[],
  limits = "yes",
  input = payload,
  differs = "yes",
  afterEnd = "yes",
) {
  const raw = calls
    .map((c) => JSON.stringify({ source, date, quote, action: "new", applies: "project", ...c }))
    .join("\n")
  const targets: (string | undefined)[] = []
  const { checks } = await checkAgreements(raw, input, { ops: before, policy, picture: undefined }, async (prompt) => {
    const { existing, proposal } = JSON.parse(prompt)
    targets.push(existing?.id)
    return JSON.stringify({
      after_end: afterEnd,
      differs,
      holds_again: "yes",
      words: proposal.quote,
      matter: "drafts",
      work_instruction: "yes",
      limits_complete: limits,
    })
  })
  const wishes = new Set<string>()
  const refused: number[] = []
  const parsed = parseAgreementProposalsJsonl(raw, input, (i) => refused.push(i))
  expect(refused).toEqual([])
  const records = parsed.flatMap((r) => {
    const check = checks[factsRecordsHash([], [r])]
    return check ? [{ ...r, check, onWish: (id: string) => wishes.add(id) }] : []
  })
  const log = after.map((o) => line(o) + "\n").join("")
  const result = previewAgreementRecords({ picture: "", log }, records, policy)
  const next = result.images?.log ?? log
  expect(next.startsWith(log)).toBe(true)
  return { ...result, targets, refused, wishes: [...wishes], added: parseLog(next.slice(log.length)).ops }
}
test("a new rule cannot share an area or instruction even when another device saves or retires it during confirmation", async () => {
  // given
  for (const state of ["live", "retired", "evicted"])
    for (const concurrent of [false, true])
      for (const applies of ["global", "project"])
        for (const copy of [false, true]) {
          const old: Op[] = [rule]
          if (state === "retired") old.push({ op: "retire", by: "human", id, t: 2, text: rule.text, scope: rule.scope })
          if (state === "evicted") old.push({ op: "evict", id, t: 2, keys: [] })
          if (copy) old.push({ ...rule, id: "aaaa222222", key: "second" })
          for (const c of [
            { text: "ＬＡＢＥＬ.", about: "drafts" },
            { text: "Sort", about: "drafts and REPORTS." },
          ]) {
            // when
            const result = await checked(concurrent ? [] : old, old, [{ ...c, applies }])
            // then
            expect(result.added).toEqual([])
            expect(result.wishes).toHaveLength(1)
          }
        }
})
test("a missing limit and conflicting new statements produce questions without a new rule", async () => {
  // given
  const newRule = { text: "Label", about: "drafts" }
  // when
  const words = "Label drafts except on Fridays"
  const input = JSON.parse(JSON.stringify(payload).replaceAll(quote, words))
  const partial = await checked([], [], [{ ...newRule, quote: words }], "no", input)
  const unrestricted = await checked([], [], [newRule], "none")
  const conflict = await checked([], [], [newRule, { ...newRule, text: "Never label" }])
  // then
  expect(conflict.added).toMatchObject([{ op: "refuse", why: "conflict" }])
  expect(partial.added).toMatchObject([{ op: "refuse", why: "missing_limit" }])
  expect(pickAgreementQuestions(partial.added, 3, Date.parse(date))?.questions).toMatchObject([
    { quote: words, why: "missing_limit" },
  ])
  expect(unrestricted.added.filter((o) => o.op === "new")).toHaveLength(1)
  expect((await checked([], [], [newRule])).added.filter((o) => o.op === "new")).toHaveLength(1)
})

test("only the speaker's own wish reaches a notice, including across a change of scope", async () => {
  // given
  for (const origin of ["person", "agent", "unknown"] as const)
    for (const sender of [undefined, { id: "other" }])
      for (const scope of ["global", "project"] as const)
        for (const limits of ["yes", "no"])
          for (const extra of ["", " Leave photos alone."]) {
            const input = {
              ...payload,
              entries: payload.entries.map((entry) => ({
                ...entry,
                entries: projectTranscriptEntries(
                  { kind: "user", origin, sender, messageId: "m", text: quote + extra, sent_at: date + "T00:00:00Z" },
                  date + "T00:00:00Z",
                ),
              })),
            }
            // when
            const result = await checked(
              [rule],
              [{ ...rule, scope }],
              [{ action: "change", id, applies: undefined }],
              limits,
              input,
            )
            // then
            expect(result.refused).toEqual(origin === "person" ? [] : [0])
            expect(result.wishes).toEqual(origin === "person" && !sender ? [id] : [])
            expect(result.added).toEqual([])
          }
})

test("repeating an instruction for future tasks does not request a change", async () => {
  // given
  const current = { ...rule, text: 'Label [about "drafts"]' }
  // when
  const result = await checked(
    [current],
    [current],
    [{ action: "change", id, applies: undefined }],
    "yes",
    payload,
    "no",
  )
  // then
  expect(result.wishes).toEqual([])
  expect(result.added).toEqual([])
})

test("a different practice for a bounded task cannot trigger a standing change", async () => {
  // given
  const call = { action: "change", id, applies: undefined }
  for (const afterEnd of ["no", "unsure", ""]) {
    // when
    const result = await checked([rule], [rule], [call], "yes", payload, "yes", afterEnd)
    // then
    expect(result.wishes).toEqual([])
    expect(result.added).toEqual([])
  }
})

test.each([
  ["Never use color", "yes", 1, 0, false],
  ["Never use color", "yes", 1, 0, true],
  ["Never use color", "no", 0, 1, false],
  ["Answer in Korean", "yes", 0, 1, false],
] as const)(
  "a general rule %s is checked for a related request (%s)",
  async (text, differs, lines, writes, retired) => {
    // given
    const words = "Always use color for drafts"
    const before: Op[] = [{ ...rule, text }]
    if (retired) before.push({ op: "retire", by: "human", id, t: 2, text, scope: rule.scope })
    const input = {
      ...payload,
      agreements: retired
        ? []
        : [{ id, text, scope: "global" as const, by: "agent" as const, n: 0, status: "active" as const }],
      entries: payload.entries.map((entry) => ({
        ...entry,
        entries: projectTranscriptEntries(
          { kind: "user", origin: "person", text: words, messageId: "m", sent_at: entry.enqueuedAt },
          entry.enqueuedAt,
        ),
      })),
    }
    // when
    const result = await checked(
      before,
      before,
      [{ quote: words, text: words, about: "drafts" }],
      "yes",
      input,
      differs,
    )
    // then
    expect(result.added.filter((o) => o.op === "new")).toHaveLength(writes)
    expect(result.wishes).toHaveLength(lines)
    expect(result.targets).toEqual(text === "Answer in Korean" ? [undefined] : lines ? [id] : [id, undefined])
  },
)
