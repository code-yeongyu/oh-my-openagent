import { describe, expect, test } from "bun:test"

import { corrections } from "./picture"
import { calculate, renderChange, type Images } from "./images"
import { decideMessage } from "./decide"
import { project } from "./project"
import type { Op } from "./ops"
import { explainAgreement } from "./explain"
import { agreementId } from "./format"
import { legacyAgreementEventKey, sourceEventKey } from "./events"
import { renderMemoryFile } from "../memfs"
const TEXT = "Private fixture wording"
const ID = agreementId(TEXT)
const DATE = "2026-01-02"
const SOURCE = { sessionId: "private-session", messageId: "private-message" }

function picture(n: number, scope = "global") {
  const status = n ? "needs-human" : "active"
  const later = { ...SOURCE, messageId: "later" }
  return renderMemoryFile(
    { description: "Agreements" },
    "- [" +
      scope +
      "] " +
      (n ? "Private revision" : TEXT) +
      " <!-- id: " +
      ID +
      "; n: " +
      n +
      "; since: " +
      DATE +
      "; last: " +
      (n ? "2026-01-03" : DATE) +
      "; status: " +
      status +
      " -->\n" +
      [SOURCE, later].map((source) => "<!-- agreement-event: " + sourceEventKey(ID, source) + " -->\n").join(""),
  )
}

describe("explainAgreement: recorded counts and receipt membership", () => {
  test("#given a new rule then a reported breach #when explained #then n is 0 then 1 and the original source still matches", () => {
    // given
    const first = picture(0, "project")
    const repeated = picture(1, "project")

    // when
    const observed = explainAgreement(first, ID, SOURCE)
    const reaffirmed = explainAgreement(repeated, ID, SOURCE)
    const later = explainAgreement(repeated, ID, {
      ...SOURCE,
      messageId: "later",
    })
    const otherPair = explainAgreement(repeated, ID, {
      sessionId: "other-session",
      messageId: SOURCE.messageId,
    })

    // then
    expect(observed.item).toMatchObject({
      scope: "project",
      by: "agent",
      status: "active",
      n: 0,
      since: DATE,
      last: DATE,
    })
    expect(observed.sourceMatch).toBe(true)
    expect(reaffirmed.item).toMatchObject({
      scope: "project",
      by: "agent",
      status: "needs-human",
      n: 1,
      since: DATE,
      last: "2026-01-03",
    })
    expect(reaffirmed.sourceMatch).toBe(true)
    expect(later.sourceMatch).toBe(true)
    expect(otherPair.sourceMatch).toBe(false)
    expect(reaffirmed.item).not.toHaveProperty("text")
  })

  test("#given a counted item #when acknowledged #then n resets to 0, the flag clears, and the receipt remains", () => {
    // given
    const flagged = picture(1)
    const acknowledged = picture(0)

    // when
    const before = explainAgreement(flagged, ID, SOURCE)
    const after = explainAgreement(acknowledged, ID, SOURCE)

    // then
    expect(before.item).toMatchObject({ n: 1, status: "needs-human" })
    expect(after.item).toMatchObject({ n: 0, status: "active" })
    expect(after.sourceMatch).toBe(true)
  })

  test("#given a current item #when explained without a source pair #then membership is unchecked", () => {
    // given
    const recorded = picture(0)

    // when
    const result = explainAgreement(recorded, ID)

    // then
    expect(result.item?.n).toBe(0)
    expect(result.sourceMatch).toBeUndefined()
  })
})

test("sources describe only matching messages and conflicting speakers stay unknown", () => {
  // given
  const rule = { op: "new", id: ID, text: TEXT, t: 1, scope: "global", key: "m" } as const
  const source = { op: "source", id: ID, t: 1, key: "m", speaker: "person" } as const
  const other = { ...source, speaker: "person:fixture" } as const
  // when
  const explain = (ops: Op[]) => explainAgreement({ ...project(ops, { threshold: 1 }), ops }, ID).sources
  // then
  expect(explain([rule, source])).toEqual([{ id: ID, key: "m", speaker: "person" }])
  for (const pair of [
    [source, other],
    [other, source],
  ]) {
    expect(explain([rule, ...pair])).toEqual([{ id: ID, key: "m", speaker: "unknown" }])
  }
  expect(explain([rule, { ...source, t: 2 }])).toEqual([])
})

test("a released rewording keeps its explicit id for receipts even after a redraw", () => {
  // given
  const original = picture(1).replace("Private revision", 'Revision [about "docs"]')
  const before = { picture: original, log: undefined }
  const row = calculate(before, 3).rows[0]
  if (!row) throw Error("missing rule")
  // when
  const view = calculate(renderChange(before, { ops: [] }), 3)
  const replay = decideMessage(
    view.ops,
    { op: "breach", id: row.id, source: SOURCE, sentAt: 5 },
    { threshold: 3, limit: 1 },
  )
  // then
  expect(row.id).toBe(ID)
  expect(view.rows).toEqual([row])
  expect(replay.ops).toEqual([])
  expect(explainAgreement(view, row.id, SOURCE).sourceMatch).toBe(true)
})

test("a structured receipt blocks its literal twin while literal first allows both", () => {
  // given
  const prior = "1c520b6155"
  const text = 'Stop [about "docs"]'
  const logId = "1234567890"
  const first = {
    picture: renderMemoryFile({ description: "Rules" }, `- [global] ${text}. <!-- id: ${prior} -->\n`),
    log: undefined,
  }
  const literal = renderChange(first, { ops: [] })
  const added = renderChange(literal, { ops: [{ op: "new", key: "start", id: logId, t: 1, text, scope: "global" }] })
  const record = (images: typeof added, id: string) =>
    renderChange(
      images,
      decideMessage(
        calculate(images, 3).ops,
        { op: "breach", id, source: SOURCE, sentAt: 5 },
        { threshold: 3, limit: 128 },
      ),
    )
  // when
  const one = record(added, logId)
  const blocked = calculate(record(one, prior), 3)
  const waiting = calculate({ picture: one.picture, log: literal.log }, 3)
  const reword = decideMessage(
    blocked.ops,
    {
      op: "breach",
      id: logId,
      source: { ...SOURCE, messageId: "edit" },
      sentAt: 6,
      text: "Verify",
    },
    { threshold: 3, limit: 128 },
  )
  const changed = calculate(renderChange(one, reword), 3)
  const both = calculate(record(record(added, prior), logId), 3)
  // then
  expect(changed.rules.get(logId)?.text).toBe('Verify [about "docs"]')
  expect(waiting.waiting).toMatchObject([{ id: logId }])
  for (const view of [blocked, waiting, changed])
    expect(explainAgreement(view, prior, SOURCE).sourceMatch).toBe("uncertain")
  expect(explainAgreement(waiting, logId, SOURCE).sourceMatch).toBe("uncertain")
  expect(explainAgreement(blocked, logId, { ...SOURCE, sessionId: "fork" }).sourceMatch).toBe("uncertain")
  expect(explainAgreement(blocked, logId, { ...SOURCE, sentAt: new Date(6).toISOString() }).sourceMatch).toBe(
    "uncertain",
  )
  expect(blocked.rules.get(prior)?.n).toBe(0)
  expect(blocked.rules.get(logId)?.n).toBe(1)
  expect(both.rows.map((row) => row.n)).toEqual([1, 1])
  for (const id of [prior, logId]) expect(explainAgreement(both, id, SOURCE).sourceMatch).toBe(true)
})

test("a marked receipt without its log waits for evidence", () => {
  // given
  const pending = picture(1).replace(" -->", "; log: l -->")
  const replaced = [...corrections(picture(0), picture(1)), ...corrections(picture(1), picture(0))]
  for (const log of [undefined, replaced.map((row) => JSON.stringify(row)).join("\n")]) {
    // when
    const view = calculate({ picture: pending, log }, 1)
    // then
    expect(view.waiting).toMatchObject([{ id: ID }])
    expect(explainAgreement(view, ID, SOURCE).sourceMatch).toBe("uncertain")
  }
})

test("two conversations reuse a message id and each receipt identifies only its own send time", () => {
  // given
  const other = { ...SOURCE, sessionId: "second" }
  const start = { log: undefined, picture: undefined }
  const record = (images: Images, source: typeof SOURCE, sentAt: number) =>
    renderChange(
      images,
      decideMessage(
        calculate(images, 3).ops,
        { op: "instruction", text: TEXT, scope: "global", source, sentAt },
        { threshold: 3, limit: 128 },
      ),
    )
  const images = record(record(start, SOURCE, 1), other, 2)
  const view = calculate(images, 3)
  const id = view.rows[0]?.id
  if (!id) throw new Error("missing rule")
  // when
  const check = (source: typeof SOURCE, time: number) =>
    explainAgreement(view, id, { ...source, sentAt: new Date(time).toISOString() }).sourceMatch
  // then
  expect([check(SOURCE, 1), check(other, 2)]).toEqual([true, true])
  expect([check(SOURCE, 2), check(other, 1)]).toEqual(["uncertain", "uncertain"])
  expect(explainAgreement(view, id, SOURCE).sourceMatch).toBe(true)
  expect(explainAgreement(view, id, { ...SOURCE, messageId: "absent" }).sourceMatch).toBe(false)
})

test("a receipt without a session binding stays unchanged and cannot certify the recorded message", () => {
  // given
  const before = renderChange(
    { log: undefined, picture: undefined },
    {
      ops: [
        { op: "new", id: ID, key: JSON.stringify([SOURCE.messageId, 1]), t: 1, scope: "global", text: TEXT },
        { op: "used", ev: sourceEventKey(ID, SOURCE) },
      ],
    },
  )
  // when
  const view = calculate(before, 3)
  const after = renderChange(before, { ops: [] })
  // then
  expect(after).toEqual(before)
  expect(view.bad).toEqual([])
  expect(explainAgreement(view, ID, SOURCE).sourceMatch).toBe("uncertain")
})

test("a date-only release receipt cannot identify the conversation", () => {
  // given
  const original = picture(0).replace(sourceEventKey(ID, SOURCE), legacyAgreementEventKey(ID, DATE))
  // when
  const view = calculate({ picture: original, log: undefined }, 3)
  // then
  expect(explainAgreement(original, ID, SOURCE).sourceMatch).toBe("uncertain")
  expect(explainAgreement(view, ID, SOURCE).sourceMatch).toBe("uncertain")
  expect(explainAgreement(view, ID, { ...SOURCE, messageId: "later" }).sourceMatch).toBe(true)
})
