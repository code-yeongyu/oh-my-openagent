import { expect, test } from "bun:test"
import { decideCommand, decideMessage } from "./decide"
import { sourceEventKey } from "./events"
import { explainAgreement } from "./explain"
import { releasedAgreementId } from "./format"
import { calculate, renderChange, union, type Images } from "./images"
import { corrections } from "./picture"
import { ended } from "./row-fields"

const date = "2026-08-11"
const now = Date.parse(date + "T11:00Z")
const policy = { threshold: 3, limit: 128 }
const source = (messageId: string) => ({ sessionId: "s", messageId })
const view = (i: Images) => calculate(i, 3)
const save = (i: Images) => renderChange(i, { ops: [] })
const merge = (a: Images, b: Images) => union(a, { log: undefined, picture: undefined }, b)
const header = "---\ndescription: Rules\n---\n"

function released(text: string, n: number, id = releasedAgreementId(text), last = date, by = "human"): Images {
  const row = `- [global] ${text} <!-- id: ${id}; by: ${by}; n: ${n}; since: 2026-08-10; last: ${last}; status: active -->\n`
  return { picture: header + row, log: undefined }
}

function breach(i: Images, id: string, messageId = "m") {
  return decideMessage(view(i).ops, { op: "breach", id, source: source(messageId), sentAt: now + 1 }, policy, i.picture)
}

test("seed 2: a stop after HEAD cannot bring the superseded sighting back", () => {
  // given
  const text = 'Wait [about "docs"]',
    id = releasedAgreementId(text)
  const prior = released(text, 1, id, date, "agent")
  const updated = 'Change [about "docs"]'
  const post = released(updated, 2, id, "2026-08-10", "agent")
  // when
  const head = renderChange(merge(prior, post), { ops: [], corrections: corrections(prior.picture, post.picture) })
  // then
  for (const stale of [prior, save(prior)]) {
    for (const image of [merge(stale, head), merge(head, stale)]) {
      expect(view(save(image)).rows).toMatchObject([{ id, text: updated, n: 2, literal: true }])
    }
  }
})

test("seed 5: a breach before sync cannot hide a higher released count", () => {
  // given
  const text = "Wait [until 2099-01-01]",
    id = releasedAgreementId(text)
  const a = released(text + ".", 0),
    b = released(text, 2)
  // when
  const offline = renderChange(a, breach(a, id))
  const together = save(merge(a, b))
  // then
  expect(view(save(merge(offline, b))).rows).toMatchObject([{ text, id, n: 2 }])
  expect(view(renderChange(together, breach(together, id))).rules.get(id)?.n).toBe(3)
})

test("seed 16: unrelated intake never transfers a structured receipt to the literal twin", () => {
  // given
  const text = 'Wait [about "docs"]',
    id = releasedAgreementId(text)
  const before = released(text, 0)
  const add = decideCommand(view(before).ops, { op: "add", text, scope: "global" }, now)
  const twin = add.ops[0]?.id
  if (!twin) throw Error("missing structured id")
  const pair = renderChange(before, add)
  const recorded = renderChange(pair, breach(pair, twin))
  // when
  const result = save(merge(recorded, released("Other", 0)))
  // then
  expect(explainAgreement(view(result), id, source("m")).sourceMatch).toBe(false)
  expect(explainAgreement(view(result), twin, source("m")).sourceMatch).toBe(true)
  expect(breach(result, id).outcome).toBe("breach")
  expect(breach(result, twin).outcome).toBe("ignored")
})

test("seed 29: the original log restores the end after a released rewrite with no log", () => {
  // given
  const text = "Send [until 2099-01-01]",
    id = "1111111111"
  const original = renderChange(
    { picture: undefined, log: undefined },
    { ops: [{ op: "add", t: now, id, scope: "global", text }] },
  )
  const missing = save({ picture: original.picture.replace("; log: s", ""), log: undefined })
  // when
  const merged = view(save(merge(missing, original)))
  // then
  expect(merged.rows).toMatchObject([{ text, id }])
  expect(merged.rows.every((r) => ended(r, Date.parse("2100-01-01")))).toBe(true)
  expect(view({ picture: missing.picture, log: undefined }).waiting).toMatchObject([{ literal: true, text }])
  expect(
    view({ picture: original.picture, log: undefined }).waiting.every((r) => ended(r, Date.parse("2100-01-01"))),
  ).toBe(true)
})

test("seed 53: equal sightings settle wording and retain both receipts in either order", () => {
  // given
  const text = "Ask [until 2099-01-01]",
    id = releasedAgreementId(text)
  const make = (word: string, m: string) => ({
    picture: released(word, 1).picture + "<!-- agreement-event: " + sourceEventKey(id, source(m)) + " -->\n",
    log: undefined,
  })
  const a = make(text, "m00"),
    b = make(text + ".", "m10")
  // when
  for (const image of [merge(save(a), b), merge(save(b), a)]) {
    const result = save(image)
    // then
    expect(view(result).rows).toMatchObject([{ text: text + ".", id, n: 1 }])
    for (const m of ["m00", "m10"]) expect(breach(result, id, m).outcome).toBe("ignored")
  }
})
