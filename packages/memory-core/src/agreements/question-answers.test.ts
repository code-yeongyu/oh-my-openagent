import { expect, test } from "bun:test"
import { admitAgreement, type AgreementCandidate } from "./admission"
import { decideCommand } from "./decide"
import { line, parseLog, type Op } from "./ops"
import { project } from "./project"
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
