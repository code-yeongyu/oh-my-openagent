import { describe, expect, test } from "bun:test"

import { explainAgreement } from "./explain"
import { agreementId } from "./format"
import { renderAgreementsFile } from "./ledger-file"
import { ackAgreement, applyAgreementRecords } from "./mutate"
import { DEFAULT_AGREEMENTS_POLICY } from "./types"

const TEXT = "Private fixture wording"
const ID = agreementId(TEXT)
const DATE = "2026-01-02"
const SOURCE = { sessionId: "private-session", messageId: "private-message" }

describe("explainAgreement: recorded counts and receipt membership", () => {
  test("#given a first observation then a reaffirmation #when explained #then n is 1 then 2 and the original source still matches", () => {
    // given
    const first = applyAgreementRecords(
      [],
      [{ action: "new", applies: "project", text: TEXT, date: DATE, source: SOURCE }],
      DEFAULT_AGREEMENTS_POLICY,
    )
    const repeated = applyAgreementRecords(
      first.items,
      [
        {
          action: "reaffirm",
          id: ID,
          text: "Private revision",
          date: "2026-01-03",
          source: { ...SOURCE, messageId: "later" },
        },
      ],
      { ...DEFAULT_AGREEMENTS_POLICY, needsHumanThreshold: 2 },
      first.receipts,
    )

    // when
    const observed = explainAgreement(renderAgreementsFile(undefined, first.items, first.receipts), ID, SOURCE)
    const reaffirmed = explainAgreement(renderAgreementsFile(undefined, repeated.items, repeated.receipts), ID, SOURCE)
    const later = explainAgreement(renderAgreementsFile(undefined, repeated.items, repeated.receipts), ID, {
      ...SOURCE,
      messageId: "later",
    })
    const otherPair = explainAgreement(renderAgreementsFile(undefined, repeated.items, repeated.receipts), ID, {
      sessionId: "other-session",
      messageId: SOURCE.messageId,
    })

    // then
    expect(observed.item).toMatchObject({
      scope: "project",
      by: "agent",
      status: "active",
      n: 1,
      since: DATE,
      last: DATE,
    })
    expect(observed.sourceMatch).toBe(true)
    expect(reaffirmed.item).toMatchObject({
      scope: "project",
      by: "agent",
      status: "needs-human",
      n: 2,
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
    const recorded = applyAgreementRecords(
      [],
      [{ action: "new", applies: "global", text: TEXT, date: DATE, source: SOURCE }],
      DEFAULT_AGREEMENTS_POLICY,
    )
    const flagged = applyAgreementRecords(
      recorded.items,
      [{ action: "reaffirm", id: ID, date: "2026-01-03", source: { ...SOURCE, messageId: "later" } }],
      { ...DEFAULT_AGREEMENTS_POLICY, needsHumanThreshold: 2 },
      recorded.receipts,
    )
    const acknowledged = ackAgreement(flagged.items, ID)

    // when
    const before = explainAgreement(renderAgreementsFile(undefined, flagged.items, flagged.receipts), ID, SOURCE)
    const after = explainAgreement(renderAgreementsFile(undefined, acknowledged ?? [], flagged.receipts), ID, SOURCE)

    // then
    expect(before.item).toMatchObject({ n: 2, status: "needs-human" })
    expect(after.item).toMatchObject({ n: 0, status: "active" })
    expect(after.sourceMatch).toBe(true)
  })

  test("#given a current item #when explained without a source pair #then membership is unchecked", () => {
    // given
    const recorded = applyAgreementRecords(
      [],
      [{ action: "new", applies: "global", text: TEXT, date: DATE, source: SOURCE }],
      DEFAULT_AGREEMENTS_POLICY,
    )

    // when
    const result = explainAgreement(renderAgreementsFile(undefined, recorded.items, recorded.receipts), ID)

    // then
    expect(result.item?.n).toBe(1)
    expect(result.sourceMatch).toBeUndefined()
  })
})
