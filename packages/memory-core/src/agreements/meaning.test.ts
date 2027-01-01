import { expect, test } from "bun:test"
import { admitAgreement, type AgreementCandidate } from "./admission"
import { agreementId } from "./format"
import { line, messageRuleId, parseLog, type Op } from "./ops"
import { planMessage } from "./plan-message"
import { project } from "./project"
import { encode } from "./row-fields"
import { DEFAULT_AGREEMENTS_POLICY as policy } from "./types"

const now = Date.UTC(2027, 0, 2)
const date = "2027-01-02"
const source = { sessionId: "s", messageId: "m" }
const fields = { text: "Label files", about: "C, mail", except: ["public files", "drafts"], until: "2028-01-01" }
const quotes = ["Always label files", "Remember to label files"]
const evidence = () => ({ origin: "person" as const, text: quotes.join(". "), sentAt: new Date(now).toISOString() })
const original: AgreementCandidate = { action: "new", applies: "project", ...fields, source, date, quote: quotes[0] }
const base = { ops: [], policy, now, confirming: true }

function plans(a: AgreementCandidate, b: AgreementCandidate) {
  return planMessage(
    [a, b].map((candidate) => ({ candidate, evidence, onRefused() {} })),
    base,
  )
}

test("a change of spelling preserves one decision and both places before and after saving", () => {
  // given
  const first = admitAgreement(original, { ...base, evidence })
  for (const text of [fields.text, "LABEL  files."])
    for (const about of [fields.about, "mail and C.", "MAIL,  C"])
      for (const except of [fields.except, ["DRAFTS.", "public  files"]])
        for (const until of [fields.until, "2028-01-02T00:00Z"]) {
          const other = { ...original, text, about, except, until, quote: quotes[1] }
          // when
          for (const [a, b] of [
            [original, other],
            [other, original],
          ] as const) {
            const group = plans(a, b)
            // then
            expect(group.map((plan) => [plan.decision.outcome, plan.quotes])).toEqual([["admitted", quotes]])
          }
          const next = { ...other, source: { ...source, messageId: "later" } }
          expect(admitAgreement(next, { ...base, ops: first.ops, evidence }).outcome).toBe("restated")
        }
})

test("a different area, exception, end or scope cannot supply the same decision", () => {
  // given
  for (const change of [
    { about: "C#, mail" },
    { except: ["drafts"] },
    { until: "2028-01-02" },
    { applies: "global" },
  ] as const) {
    const other = { ...original, ...change, quote: quotes[1] }
    // when
    for (const group of [plans(original, other), plans(other, original)]) {
      // then
      if ("about" in change) {
        expect(group.map((p) => p.decision.outcome)).toEqual(["admitted", "admitted"])
        continue
      }
      expect(group.flatMap((plan) => plan.decision.ops)).toEqual([])
      expect(group.map((plan) => plan.event?.kind)).toEqual(["contradiction"])
    }
  }
})

test("an unrestricted rule still requires all its qualifications", () => {
  for (const limit of [{ except: fields.except }, { until: fields.until }]) {
    // given
    const op: Op = {
      op: "new",
      id: "1234567890",
      text: encode({ text: fields.text, ...limit }),
      key: "old",
      t: now - 1,
      scope: "project",
    }
    const context = { ...base, ops: [op], evidence }
    const next = { ...original, except: undefined, until: undefined }
    // when
    const part = admitAgreement({ ...next, ...limit }, context)
    // then
    expect(part.ops).toEqual([])
    expect(admitAgreement(next, context).outcome).toBe("held_conflict")
  }
})

test("equivalent stored rows keep both historical ids and the exact lines", () => {
  // given
  const lines = [
    ['Label [about "C, mail"]', "86765a631d", "48988db026"],
    ['LABEL. [about "mail and C."]', "b430df5eb0", "c02e3191d2"],
  ] as const
  const log = lines.map(([text, old, id]) => {
    expect(agreementId(text)).toBe(old)
    expect(messageRuleId(text, "m")).toBe(id)
    return line({ op: "new", text, id, t: now, key: "m", scope: "project" })
  })
  // when
  const { ops } = parseLog(log.join("\n") + "\n")
  // then
  expect(ops.map(line)).toEqual(log)
  expect(project(ops, { threshold: 3 }).rows.map((r) => r.ids.toSorted())).toEqual([["48988db026", "c02e3191d2"]])
})
