import { expect, test } from "bun:test"
import {
  DEFAULT_AGREEMENTS_POLICY as policy,
  line,
  parseAgreementProposalsJsonl,
  previewAgreementRecords,
  type FactsPayload,
  type Op,
} from "@oh-my-opencode/memory-core"
import { projectTranscriptEntries } from "@oh-my-opencode/memory-core"

const date = "2026-12-01"
const source = { sessionId: "s", messageId: "m" }
const quote = "Always label drafts too."
const id = "1234567890"
const rule: Op = { op: "new", id, scope: "global", text: 'Label [about "reports"]', t: 1, key: "old" }
const payload: FactsPayload = {
  version: 1,
  identity: "demo",
  today: date,
  knownPeople: [],
  primaryHuman: { slug: "human", aliases: [] },
  entries: [
    {
      version: 1,
      identity: "demo",
      sessionId: "s",
      conversationId: "s",
      enqueuedAt: date + "T00:00:00Z",
      range: { start_message_id: "m", end_message_id: "m", start_line: 0, end_snapshot_line: 1 },
      entries: projectTranscriptEntries(
        { kind: "user", origin: "person", messageId: "m", text: quote, sent_at: date + "T00:00:00Z" },
        date + "T00:00:00Z",
      ),
    },
  ],
}
test("old proposals remain readable but cannot edit the ledger even with an old approval", () => {
  // given
  const proposals = [
    { action: "extend", id, about: "drafts" },
    { action: "propose-retire", id, reason: "Change" },
    { action: "restate", id },
    { action: "new", replaces: id, text: "Sort", about: "reports", applies: "project" },
  ]
  for (const proposal of proposals) {
    const raw = JSON.stringify({ ...proposal, source, date, quote })
    const records = parseAgreementProposalsJsonl(raw, payload, () => {
      throw Error("unreadable")
    })
    expect(records).toHaveLength(1)
    // when
    const result = previewAgreementRecords(
      { picture: "", log: line(rule) + "\n" },
      records.map((r) => ({ ...r, check: "yes" as const })),
      policy,
    )
    // then
    expect(result.images).toBeUndefined()
  }
})
