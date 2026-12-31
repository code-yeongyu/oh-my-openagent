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

function breach(i: Images, id: string, messageId = "m", sessionId = "s") {
  const message = { op: "breach", id, source: { messageId, sessionId }, sentAt: now + 1 } as const
  return decideMessage(view(i).ops, message, policy, i.picture)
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

test.each([false, true])(
  "eighth seeds 21 and 36: three writers preserve shared receipts (prior receipt %s)",
  (prior) => {
    // given
    const text = 'Wait [about "docs"]',
      id = releasedAgreementId(text)
    const literal = released(text, 0)
    const event = `<!-- agreement-event: ${sourceEventKey(id, source("m"))} -->\n`
    const before = prior ? save({ ...literal, picture: released(text, 1).picture + event }) : literal
    const add = decideCommand(view(before).ops, { op: "add", text, scope: "global" }, now)
    const twin = add.ops[0]?.id
    if (!twin) throw Error("missing structured id")
    const pair = renderChange(before, add)
    const recorded = renderChange(pair, breach(pair, twin))
    // when
    const copy = renderChange(literal, add)
    const offline = renderChange(copy, breach(copy, twin, "m", prior ? "s" : "fork"))
    const other = prior
      ? renderChange(literal, decideCommand(view(literal).ops, { op: "add", text, scope: "global" }, now))
      : save({ ...copy, picture: recorded.picture })
    const target = view(other).rows.find((r) => !r.literal)?.id
    if (!target) throw Error("missing third device rule")
    const hit = breach(other, target)
    const third = renderChange(other, hit)
    // then
    expect(target === twin).toBe(!prior)
    expect(hit.outcome).toBe("breach")
    for (const image of [
      merge(recorded, released("Other", 0)),
      merge(recorded, offline),
      merge(offline, recorded),
      merge(merge(recorded, offline), third),
      merge(third, merge(offline, recorded)),
    ]) {
      const result = save(image)
      const ledger = view(result)
      expect(ledger.ops.filter((o) => o.op === "breach" && o.id === twin)).toHaveLength(1)
      expect(explainAgreement(ledger, id, source("m")).sourceMatch).toBe("uncertain")
      expect(explainAgreement(ledger, twin, source("m")).sourceMatch).toBe(true)
      expect(breach(result, id).outcome).toBe("ignored")
      expect(ledger.rules.get(id)?.n).toBe(Number(prior))
      expect(ledger.rules.get(twin)?.n).toBe(1)
      expect(breach(result, twin).outcome).toBe("ignored")
    }
  },
)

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

const fields = ' [about "docs"] [except "draft"] [until 2099-01-01]'

test.each(["add", "again", "breach", "restore", "retire", "drop", "ack"] as const)(
  "sixth seed 5: %s on a released copy before its log arrives keeps the original fields",
  (op) => {
    // given
    const text = "Ask" + fields
    const id = "1111111111"
    const original = renderChange(
      { picture: undefined, log: undefined },
      {
        ops: [{ op: "new", key: "first", t: now, text, id, scope: "global" }],
      },
    )
    const missing = save(released(op === "add" || op === "again" ? "Ask" : text, 1, id, date, "agent"))
    const prior = view(missing).ops
    const message = { source: source("m"), sentAt: now + 1, speaker: "person" }
    // when
    const decision =
      op === "breach"
        ? decideMessage(prior, { ...message, op, id, text: "Confirm" }, policy)
        : op === "again"
          ? decideMessage(prior, { ...message, op: "instruction", scope: "global", text: "Ask" }, policy)
          : decideCommand(prior, op === "add" ? { op, scope: "global", text: "Ask" } : { op, id }, now + 1)
    const copy = renderChange(missing, decision)
    // then
    expect(decision.outcome).toBe(op === "add" ? "restore" : op)
    for (const image of [merge(original, copy), merge(copy, original)]) {
      const restored = view(save(image))
      const row = restored.rules.get(id)
      expect(row).toMatchObject({
        text: (op === "breach" ? "Confirm" : "Ask") + fields,
        state: op === "drop" ? "gone" : op === "retire" ? "retired" : "live",
        n: op === "ack" || op === "drop" ? 0 : op === "breach" ? 2 : 1,
      })
      if (op === "again" || op === "breach")
        expect(explainAgreement(restored, id).sources).toMatchObject([{ speaker: "person" }])
    }
  },
)

test("a released edit followed by a literal restore cannot give a standing rule an end", () => {
  // given
  const id = "1111111111"
  const original = renderChange(
    { picture: undefined, log: undefined },
    { ops: [{ op: "new", key: "first", t: now, text: "Check", scope: "global", id }] },
  )
  const edited = save(released("Ask" + fields, 1, id, date, "agent"))
  // when
  const copy = renderChange(edited, decideCommand(view(edited).ops, { op: "restore", id }, now + 1))
  // then
  expect(view(copy).rows).toMatchObject([{ text: "Ask" + fields, literal: true }])
  expect(view(save(merge(copy, original))).rows).toMatchObject([{ text: "Ask", by: "human" }])
})

test.each([false, true])("sixth seed 1: an offline agent copy preserves the person's rule (retired %s)", (retire) => {
  // given
  const text = 'Wait [except "file"]'
  const id = releasedAgreementId(text)
  const prior = released(text, 0, id, "2026-08-10")
  const human = { ...prior, picture: prior.picture?.replace("[global]", "[project]") }
  const agent = save(released(text.toLowerCase(), 3, id, date, "agent"))
  const offline = retire ? renderChange(agent, decideCommand(view(agent).ops, { op: "retire", id }, now)) : agent
  // when
  for (const image of [merge(offline, human), merge(human, offline)]) {
    const hit = decideMessage(
      view(image).ops,
      { op: "breach", id, text: "Change", sentAt: now + 1, source: source("m") },
      policy,
    )
    const joined = view(renderChange(image, hit))
    // then
    expect(joined.rules.get(id)).toMatchObject({
      by: "human",
      scope: "project",
      text,
      literal: true,
      n: retire ? 3 : 4,
      state: retire ? "retired" : "live",
    })
  }
})

test("H4e a punctuated suffix creates a structured rule beside a released literal", () => {
  // given
  const text = "Ask" + fields
  const before = save(released(text, 1))
  const ops = view(before).ops
  const input = { text: text + ".", scope: "global" } as const
  // when
  for (const decision of [
    decideCommand(ops, { ...input, op: "add" }, now),
    decideMessage(ops, { ...input, op: "instruction", source: source("m"), sentAt: now }, policy),
  ]) {
    const rows = view(renderChange(before, decision)).rows
    // then
    expect(rows.filter((row) => row.literal)).toMatchObject([{ text, n: 1 }])
    expect(rows.filter((row) => !row.literal)).toMatchObject([{ text, n: 0 }])
  }
})
