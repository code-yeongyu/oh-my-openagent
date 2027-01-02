import { expect, test } from "bun:test"
import { admitAgreement } from "./admission"
import { deliverAgreementQuestions } from "./question-delivery"
import { settleLedger } from "./publication"
import { AGREEMENTS_LOG_PATH } from "./types"
import { author, killWriter } from "./devices.test-support"
import { syncStores } from "./sync-stores.test-support"
import { changeLedger, readLedger } from "./ledger"
import { answerAgreementQuestion, pickAgreementQuestions } from "./questions"
import { DEFAULT_AGREEMENTS_POLICY as policy } from "./types"
import { type Op } from "./ops"
import type { GitMemoryRepo } from "../git"

const now = Date.parse("2027-01-01T12:00:00Z")
function hold(n: number, sender?: { id: string }) {
  const quote = "Original words " + n
  return admitAgreement(
    { action: "new", text: "Proposed " + n, quote, date: "2027-01-01", source: { sessionId: "s", messageId: "m" + n } },
    {
      ops: [],
      policy,
      now,
      evidence: () => ({ origin: "person", sender, text: quote, sentAt: new Date(now - 100 + n).toISOString() }),
    },
  ).ops
}
function reserve(repo: GitMemoryRepo, clock = now) {
  return changeLedger(
    repo,
    author,
    (ops) => {
      const batch = pickAgreementQuestions(ops, 3, clock)
      if (!batch) throw new Error("No open question")
      return { outcome: "ignored" as const, ops: [batch.line], ids: batch.line.ids }
    },
    { writer: "agreement-questions" },
  )
}

test("a new local date and 20 hours are both required even across zone and clock changes", () => {
  // given
  const history = [1, 2, 3, 4].flatMap((n) => hold(n))
  const tz = process.env.TZ
  try {
    process.env.TZ = "America/Los_Angeles"
    const pick = (ops: Op[], date: string) => pickAgreementQuestions(ops, 3, Date.parse(date))
    // when
    const first = pick(history, "2027-01-02T07:59:59Z")
    if (!first) throw Error("missing first batch")
    history.push(first.line)
    expect(pick(history, "2027-01-02T08:00:00Z")).toBeUndefined()
    process.env.TZ = "UTC"
    expect(pick(history, "2027-01-02T07:59:59Z")).toBeUndefined()
    expect(pick(history, "2027-01-02T07:00:00Z")).toBeUndefined()
    process.env.TZ = "America/Los_Angeles"
    expect(pick(history, "2027-01-03T03:59:58Z")).toBeUndefined()
    const second = pick(history, "2027-01-03T03:59:59Z")
    if (!second) throw Error("missing second batch")
    history.push(second.line)
    // then
    expect(first.questions.map((q) => q.quote)).toEqual(["Original words 4", "Original words 3", "Original words 2"])
    expect(first.line.day).toBe("2027-01-01")
    expect(second.line.day).toBe("2027-01-02")
    expect(pick(history, "2027-01-03T07:59:59Z")).toBeUndefined()
    expect(pick(history, "2027-01-03T23:59:59Z")?.questions.map((q) => q.quote)).toEqual(["Original words 1"])
  } finally {
    if (tz === undefined) delete process.env.TZ
    else process.env.TZ = tz
  }
})

test("an unquoted legacy refusal stays out and the speaker ID selects the quote", () => {
  // given
  const history = [
    ...hold(1, { id: "a" }),
    ...hold(2, { id: "b" }),
    ...hold(3).map((o) => (o.op === "refuse" ? { ...o, quote: undefined } : o)),
  ]
  // when
  const batch = pickAgreementQuestions(history, 3, now, { id: "a" })
  // then
  expect(batch?.questions).toMatchObject([{ quote: "Original words 1", why: "no_target" }])
  expect(pickAgreementQuestions(history, 3, now)).toBeUndefined()
})

test("two disconnected devices can repeat a question and count both batches after sync", async () => {
  // given
  const { a, b, sync } = await syncStores()
  const add = (repo: GitMemoryRepo, n: number) =>
    changeLedger(repo, author, () => ({ outcome: "ignored", ops: hold(n) }))
  await add(a, 1)
  await sync()
  await add(a, 2)
  await add(b, 3)
  // when
  const left = await reserve(a)
  const right = await reserve(b)
  await sync()
  // then
  expect(left.ids[1]).toEqual(right.ids[1])
  expect(left.ids[0]).not.toBe(right.ids[0])
  for (const repo of [a, b]) {
    const { ops } = await readLedger(repo)
    expect(ops.filter((o) => o.op === "asked")).toHaveLength(2)
    expect(pickAgreementQuestions(ops, 3, now)).toBeUndefined()
    const next = await reserve(repo, now + 86400000)
    expect(next.ids).toEqual([right.ids[0], left.ids[0], left.ids[1]])
    const joined = await readLedger(repo)
    expect(pickAgreementQuestions(joined.ops, 3, now + 172800000)).toBeUndefined()
    expect(joined.refused).toHaveLength(3)
    expect(joined.rows).toHaveLength(0)
  }
})

const before = [
  "read tree",
  "private index",
  "write tree",
  "commit tree",
  "write marker",
  "sync marker",
  "install marker",
  "sync directory",
  "before HEAD",
]
for (const step of [
  ...before,
  "HEAD",
  "index " + AGREEMENTS_LOG_PATH,
  "work " + AGREEMENTS_LOG_PATH,
  "remove marker",
  "sync removal",
]) {
  test("a kill after display at " + step + " recovers once without another display", async () => {
    // given
    const { a } = await syncStores()
    await changeLedger(a, author, () => ({ outcome: "ignored", ops: hold(1) }))
    // when
    await killWriter(a, step, { askAt: now }, "Original words 1")
    await settleLedger(a.dir)
    // then
    const view = await readLedger(a)
    expect(view.ops.filter((o) => o.op === "asked")).toHaveLength(before.includes(step) ? 0 : 1)
    expect(!!pickAgreementQuestions(view.ops, 3, now)).toBe(before.includes(step))
    expect(pickAgreementQuestions(view.ops, 3, now + 86400000)?.questions).toHaveLength(1)
    expect(view.rows).toHaveLength(0)
    const shown: string[] = []
    await deliverAgreementQuestions(a, undefined, {
      threshold: 3,
      korean: false,
      now: () => now + 1,
      show(line) {
        shown.push(line)
        return true
      },
    })
    expect(shown).toEqual([])
    expect((await readLedger(a)).ops.filter((o) => o.op === "asked").map((o) => o.at)).toEqual([now])
    expect(await a.status()).toBe("")
  })
}

test("a future statement waits and a receipt earlier than the statement cannot authorize either command", () => {
  // given
  const history = hold(1)
  const question = history.find((o) => o.op === "refuse")
  if (!question) throw Error("Missing statement")
  const { id, t } = question
  const early = { op: "asked" as const, at: t - 60_000, day: "2027-01-01", ids: [id] }
  // when
  const before = pickAgreementQuestions(history, 3, early.at)
  const ready = pickAgreementQuestions(history, 3, t)
  // then
  for (const text of [undefined, "Check package seals"]) {
    const answer = (receipt: Op) => answerAgreementQuestion([...history, receipt], id, text, t + 120_000, t + 120_000)
    expect(() => answer(early)).toThrow("No open question")
    if (!ready) throw Error("Missing display at statement time")
    expect(answer(ready.line).ops.some((o) => o.op === "answer" && o.id === id)).toBe(true)
  }
  expect(before).toBeUndefined()
})
