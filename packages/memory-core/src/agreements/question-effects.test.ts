import { expect, test } from "bun:test"
import { history, start } from "./question-ledger.test-support"
import { line, parseLog } from "./ops"
import { draw, waitingRows } from "./picture"
import { explainAgreement } from "./explain"
import { decideMessage } from "./decide"

function required(id: string | undefined) {
  if (!id) throw Error("Expected a recorded id")
  return id
}

const check = { text: "Check", about: "C" }
const wait = { text: "Wait", about: "C" }

test("a held repeat leaves a simultaneous replacement and breach from different messages intact", () => {
  // given
  const a = history(),
    b = history()
  const old = required(a.save("First", start, wait).id)
  b.ops.push(...a.ops)
  const id = a.save("Second", start + 1, check).id
  if (!id) throw Error("Missing Check")
  b.save("Held", start + 2, { ...check, conflictsWith: old })
  a.save("Held", start + 2, check)
  a.save("Replace", start + 2, { ...check, replaces: old })
  a.save("Miss", start + 2, { action: "broken", id })
  // when
  a.ops.push(...parseLog(b.ops.map(line).join("\n")).ops)
  const view = a.view()
  const sources = explainAgreement({ ...view, ops: a.ops }, id).sources
  // then
  expect(view.rows.map((r) => r.id)).toEqual([id])
  expect(sources?.map((s) => s.quote).sort()).toEqual(["Miss", "Replace", "Second"])
})

test("a held reply cannot close the question it answered offline", () => {
  // given
  const a = history(),
    b = history()
  const old = required(a.save("First", start, wait).id)
  const question = a.save("Hold", start + 1, { text: "Check" }).id
  b.ops.push(...a.ops)
  a.ask()
  a.save("Reply", start + 12, { ...check, question })
  b.save("Reply", start + 12, { ...check, conflictsWith: old })
  // when
  a.ops.push(...b.ops)
  // then
  expect(a.view().refused.map((r) => r.id)).toContain(required(question))
})

test("the proposed id matches even when two quotes are disjoint", () => {
  // given
  const a = history()
  const old = required(a.save("First", start, wait).id)
  const msg = "Option one. First choice."
  const held = a.save(msg, start + 1, { text: "Use ①", about: "C", quote: "Option one", conflictsWith: old })
  // when
  const retry = a.save(msg, start + 1, { text: "Use 1", about: "C", quote: "First choice" })
  // then
  expect(retry).toEqual({ outcome: "held_conflict", id: held.id, ops: [] })
})

test("a marked row with only its repeat in the log still takes a slot", () => {
  // given
  const a = history()
  a.save("First", start, check)
  a.save("Repeat", start + 1, check)
  const picture = draw(undefined, a.ops, 3, start + 2)
  const partial = a.ops.filter((o) => o.op === "again")
  // when
  const decision = decideMessage(
    partial,
    {
      op: "instruction",
      text: "Wait",
      scope: "project",
      sentAt: start + 3,
      source: { messageId: "other", sessionId: "s" },
    },
    { threshold: 3, limit: 1 },
    picture,
  )
  // then
  expect(waitingRows(picture, partial)).toHaveLength(1)
  expect(decision.outcome).toBe("refuse")
})

test("a suppressed restatement cannot return as a creation on replay", () => {
  // given
  const a = history(),
    b = history()
  const old = required(a.save("First", start, wait).id)
  b.ops.push(...a.ops)
  const question = a.save("Second", start + 1, { ...check, conflictsWith: old }).id
  a.ask()
  a.save("No", start + 12, { question, decline: true })
  b.save("Second", start + 1, check)
  b.save("Instead", start + 2, { ...check, replaces: old })
  a.ops.push(...b.ops)
  // when
  const replay = a.save("Instead", start + 2, { ...check, replaces: old })
  // then
  expect(replay.ops).toEqual([])
  expect(a.view().rows.map((r) => r.id)).toEqual([old])
})

test("a short quote can match the second occurrence", () => {
  // given
  const a = history()
  const old = required(a.save("First", start, wait).id)
  const msg = "Check first for docs. For C, Check first before publishing."
  const question = a.save(msg, start + 1, {
    ...check,
    conflictsWith: old,
    quote: "For C, Check first before publishing.",
  }).id
  a.ask()
  a.save("No", start + 12, { question, decline: true })
  // when
  const retry = a.save(msg, start + 1, { text: "Verify", about: "C", quote: "Check first", replaces: old })
  // then
  expect(retry.ops).toEqual([])
  expect(a.view().rows.map((r) => r.id)).toEqual([old])
})

test("a breach quote does not change which instruction replaced Wait", () => {
  // given
  const a = history()
  const old = required(a.save("First", start, wait).id)
  const id = a.save("Second", start + 1, check).id
  const msg = "Check was missed. For C, Check instead of Wait."
  const quote = "Check was missed."
  const question = a.save(msg, start + 2, { text: "Miss", quote }).id
  a.ask()
  a.save("No", start + 12, { question, decline: true })
  a.save(msg, start + 2, { ...check, replaces: old, quote: "For C, Check instead of Wait." })
  // when
  a.save(msg, start + 2, { action: "broken", id, quote })
  a.ops.splice(0, a.ops.length, ...parseLog(a.ops.map(line).reverse().join("\n")).ops)
  // then
  expect(a.view().rows).toMatchObject([{ id, n: 1 }])
  expect(a.view().rows).toHaveLength(1)
})

test("a capacity refusal cannot hide a conflict on the same proposal", () => {
  // given
  const a = history(1)
  const old = required(a.save("First", start, wait).id)
  a.save("Miss", start + 1, { action: "broken", id: old })
  expect(a.save("Second", start + 2, check).outcome).toBe("held_ledger_full")
  // when
  const held = a.save("Second", start + 2, { ...check, conflictsWith: old })
  const retry = a.save("Second", start + 2, { ...check, replaces: old })
  // then
  expect(held.ops).toMatchObject([{ op: "refuse", why: "conflict" }])
  expect(retry.outcome).toBe("held_conflict")
  expect(a.view().refused[0]?.why).toBe("conflict")
})

test("a delayed replacement before a no stays out even with a second conflict", () => {
  // given
  const a = history(),
    b = history(),
    c = history()
  const old = required(a.save("First", start, wait).id)
  b.ops.push(...a.ops)
  c.ops.push(...a.ops)
  const question = a.save("One", start + 1, { ...check, conflictsWith: old }).id
  a.save("Two", start + 2, { ...check, conflictsWith: old })
  a.ask()
  a.save("No", start + 12, { question, decline: true })
  b.save("One", start + 1, check)
  b.save("Two", start + 2, check)
  c.save("Two", start + 2, check)
  c.save("Three", start + 3, { ...check, replaces: old })
  // when
  a.ops.push(...b.ops, ...c.ops)
  // then
  expect(a.view().rows.map((r) => r.id)).toEqual([old])
  expect(a.save("Four", start + 4, { ...check, replaces: old }).ops).toEqual([])
})

test("the latest no blocks a separate earlier message only on the matching subject", () => {
  // given
  const a = history()
  const old = required(a.save("First", start, wait).id)
  const question = a.save("One", start + 1, { ...check, conflictsWith: old }).id
  a.ask()
  a.save("No", start + 12, { question, decline: true })
  // when
  const late = a.save("Four", start + 4, { ...check, text: "CHECK", replaces: old })
  const sharp = a.save("Sharp", start + 4, { ...check, about: "C#" })
  // then
  expect(late.outcome).toBe("held_outdated")
  expect(sharp.outcome).toBe("admitted")
  expect(
    a
      .view()
      .rows.map((r) => r.id)
      .sort(),
  ).toEqual([old, required(sharp.id)].sort())
})

test.each([true, false])("a rule between two identical quotes stands alone, declined=%s", (decline) => {
  // given
  const a = history(),
    b = history()
  const msg = "Check first. Lint C. Check first."
  const old = required(a.save("First", start, wait).id)
  const lint = { text: "Lint", about: "C", quote: "Lint C" }
  const question = a.save(msg, start + 1, {
    ...check,
    quote: "Check first",
    conflictsWith: decline ? old : undefined,
  }).id
  if (decline) {
    a.ask()
    a.save("No", start + 12, { question, decline: true })
  }
  // when
  const result = a.save(msg, start + 1, lint)
  b.save(msg, start + 1, lint)
  b.ops.push(...parseLog(a.ops.map(line).reverse().join("\n")).ops)
  // then
  expect(result.outcome).toBe("admitted")
  expect(b.view().rows).toHaveLength(decline ? 2 : 3)
})
