import { describe, expect, test } from "bun:test"

import { explainAgreement } from "./explain"
import { agreementId } from "./format"
import { sourceEventKey } from "./events"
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
