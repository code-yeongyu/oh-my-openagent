import { expect, test } from "bun:test"
import { admitAgreement, type AgreementCandidate } from "./admission"
import { decideCommand } from "./decide"
import { line, parseLog, type Op } from "./ops"
import { project } from "./project"
import { draw, takeOver } from "./picture"
import { parseAgreementsLedger, serializeAgreementsLedger } from "./format"
import { pickAgreementQuestions } from "./questions"
import { DEFAULT_AGREEMENTS_POLICY as policy } from "./types"

const start = Date.UTC(2027, 0, 1)
const day = 86400000

function history() {
  const ops: Op[] = []
  const view = () => project(ops, { threshold: 3 })
  function save(messageId: string, t: number, fields: Partial<AgreementCandidate>, now = t) {
    const result = admitAgreement(
      { action: "new", date: "2027-01-01", quote: messageId, source: { sessionId: "s", messageId }, ...fields },
      { ops, policy, now, evidence: () => ({ origin: "person", text: messageId, sentAt: new Date(t).toISOString() }) },
    )
    ops.push(...result.ops)
    return result
  }
  function ask() {
    const batch = pickAgreementQuestions(ops, 3, start + 10)
    if (!batch) throw Error("Missing question")
    ops.push(...parseLog(line(batch.line)).ops)
  }
  return { ops, view, save, ask }
}

for (const when of ["never", "before", "same instant", "expired"]) {
  test(`#given a hold #when answered outside its window (${when}) #then nothing changes`, () => {
    const { save, ask, ops } = history()
    const question = save("Hold", start, { text: "Wait" }).id
    if (when !== "never") ask()
    const n = ops.length
    const t = start + (when === "before" ? 9 : when === "same instant" ? 10 : 11)
    save("Yes", t, { question, text: "Wait", about: "C" }, when === "expired" ? start + 16 * day : start + 12)
    expect(ops).toHaveLength(n)
  })
}

test.each([false, true])("a no survives delayed reporting under any rule id, disconnected=%s", (offline) => {
  // given
  const { ops, save, ask, view } = history()
  const old = save("Wait", start, { text: "Wait", about: "C" }).id
  if (!old) throw Error("Missing old rule")
  const proposed = { text: "Check first", about: "C" }
  const question = save("Check", start + 1, { ...proposed, conflictsWith: old }).id
  ask()
  const branch = history()
  branch.ops.push(...ops)
  // when
  expect(save("No", start + 12, { question, decline: true }).outcome).toBe("declined")
  const writer = offline ? branch : { save }
  for (const text of ["Check first", "Verify"]) {
    const late = writer.save("Check", start + 1, { ...proposed, text, replaces: old }, start + 15)
    if (offline) ops.push(...late.ops)
    else expect(late.ops).toEqual([])
  }
  // then
  expect(view().rows.map((r) => r.id)).toEqual([old])
  expect(save("New order", start + 16, { ...proposed, replaces: old }).outcome).toBe("superseded")
})

test("only retirement of the conflicting id closes an inferred clash", () => {
  // given
  const { save, ops, view } = history()
  const c = save("C", start, { text: "Check", about: "C" })
  const other = save("Sharp", start + 1, { text: "Check", about: "C#" })
  if (!c.id || !other.id) throw Error("Missing rule")
  const held = save("Exception", start + 2, { text: "Check", about: "C", except: ["CI"] })
  if (!held.id) throw Error("Missing hold")
  // when
  ops.push(...decideCommand(ops, { op: "retire", id: other.id }, start + 3).ops)
  // then
  expect(view().refused.map((r) => r.id)).toEqual([held.id])
  ops.push(...decideCommand(ops, { op: "retire", id: c.id }, start + 4).ops)
  expect(view().refused).toEqual([])
})

test.each(["task", "repeated"])("a %s reply closes the hold without adding a rule", (mode) => {
  // given
  const { save, ask, view } = history()
  const question = save("Hold", start, { text: "Wait" }).id
  ask()
  const fields = { text: "Pause", about: "C" }
  if (mode === "repeated") save("Reply", start + 12, fields)
  // when
  const answer = save("Reply", start + 12, { ...fields, question, until: mode === "task" ? "task" : undefined })
  // then
  expect(answer.ops.map((o) => o.op)).toEqual(["answer"])
  expect(view().refused).toEqual([])
  expect(view().rows).toHaveLength(mode === "task" ? 0 : 1)
})

test.each([false, true])(
  "a declined creation cannot leak from the picture and a later repeat survives, repeat=%s",
  (repeat) => {
    // given
    const a = history()
    const b = history()
    const fields = { text: "Check", about: "C" }
    const question = a.save("Original", start, { text: "Check" }).id
    a.ask()
    a.save("No", start + 12, { question, decline: true })
    const saved = b.save("Original", start, fields)
    if (!saved.id) throw Error("Missing offline rule")
    if (repeat) expect(b.save("Later", start + 20, fields).outcome).toBe("restated")
    // when
    a.ops.push(...b.ops)
    const before = draw(undefined, b.ops, 3, start + 30)
    const after = draw(before, a.ops, 3, start + 30)
    expect(a.view().rows.map((r) => r.id)).toEqual(repeat ? [saved.id] : [])
    const items = parseAgreementsLedger(before).items.map(({ log, ...item }) => item)
    const released = serializeAgreementsLedger(items)
    a.ops.push(...takeOver(released, a.ops))
    // then
    expect(items).toHaveLength(1)
    expect(parseAgreementsLedger(after).items.map((r) => r.id)).toEqual(repeat ? [saved.id] : [])
    expect(a.view().rows.map((r) => r.id)).toEqual(repeat ? [saved.id] : [])
    if (repeat) expect(a.save("Later", start + 20, fields).outcome).toBe("repeated")
  },
)

test("a request to bring back a replaced rule conflicts with the live successor", () => {
  // given
  const { save, view, ops } = history()
  const first = { text: "Wait", about: "C" }
  const old = save("Original", start, first)
  const next = save("Change", start + 1, { text: "Check", about: "C", replaces: old.id })
  if (!next.id) throw Error("Missing successor")
  // when
  save("Again", start + 2, first)
  const target = view().refused[0]?.target
  ops.push(...decideCommand(ops, { op: "retire", id: next.id }, start + 3).ops)
  // then
  expect(target).toBe(next.id)
  expect(view().refused).toEqual([])
})

test("an unanswered conflict cannot be reinterpreted as a replacement by another reporter", () => {
  // given
  const { save, view } = history()
  const old = save("Original", start, { text: "Wait", about: "C" })
  if (!old.id) throw Error("Missing original rule")
  const proposal = { text: "Check", about: "C" }
  const held = save("Check", start + 1, { ...proposal, conflictsWith: old.id })
  // when
  const retry = save("Check", start + 1, { ...proposal, text: "Verify", replaces: old.id })
  // then
  expect(retry).toEqual({ outcome: "held_conflict", ops: [], id: held.id })
  expect(view().rows[0]?.id).toBe(old.id)
})

test("a second successor still blocks an obsolete rule", () => {
  // given
  const { save, view } = history()
  const first = { text: "Wait", about: "C" }
  const old = save("First", start, first)
  const mid = save("Second", start + 1, { text: "Check", about: "C", replaces: old.id })
  const last = save("Third", start + 2, { text: "Test", about: "C", replaces: mid.id })
  // when
  const again = save("Fourth", start + 3, first)
  // then
  expect(again.outcome).toBe("held_conflict")
  expect(view().refused).toMatchObject([{ target: last.id }])
  expect(view().rows).toMatchObject([{ id: last.id }])
})

test("a separate quote about the same subject remains independent of a held conflict", () => {
  // given
  const { save, view } = history()
  const old = save("First", start, { text: "Wait", about: "C" })
  const message = "Check instead of waiting for C. Also lint C before merging."
  save(message, start + 1, {
    text: "Check",
    about: "C",
    conflictsWith: old.id,
    quote: "Check instead of waiting for C",
  })
  // when
  const lint = save(message, start + 1, { text: "Lint", about: "C", quote: "Also lint C before merging" })
  // then
  expect(lint.outcome).toBe("admitted")
  expect(view().refused).toHaveLength(1)
  expect(view().rows).toHaveLength(2)
})
