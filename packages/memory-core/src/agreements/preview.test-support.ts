import { randomUUID } from "node:crypto"
import { renderAgreementsTarget } from "../facts/agreements-target"
import { renderMemoryFile, parseMemoryFile } from "../memfs"
import { serializeAgreementEvents } from "./events"
import { parseAgreementsLedger, serializeAgreementsLedger } from "./format"
import type { AgreementExtractionRecord, AgreementItem, AgreementsPolicy } from "./types"

export function preview(
  existing: readonly AgreementItem[],
  inputs: readonly AgreementExtractionRecord[],
  policy: AgreementsPolicy,
  prior?: { receipts: readonly string[]; log?: string },
) {
  const picture = renderMemoryFile(
    { description: "Agreements" },
    serializeAgreementsLedger(existing, serializeAgreementEvents(prior?.receipts ?? [])),
  )
  const records = inputs.map((record) => ({
    ...record,
    source: {
      ...(record.source ?? { sessionId: "test", messageId: randomUUID() }),
      sentAt: record.date + "T12:00:00Z",
    },
  }))
  const { images, events } = renderAgreementsTarget({ picture, log: prior?.log }, records, policy)
  const { items, receipts } = parseAgreementsLedger(parseMemoryFile(images?.picture ?? picture).body)
  return { items, receipts, events, log: images?.log ?? prior?.log }
}
