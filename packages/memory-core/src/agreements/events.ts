import { createHash } from "node:crypto"

import type { AgreementExtractionRecord, AgreementItem, AgreementSourceEvent } from "./types"

const PREFIX = "<!-- agreement-event:"
const LINE = /^<!-- agreement-event: ([0-9a-f]{64}) -->$/

export function parseAgreementEventLine(line: string): string | undefined {
  if (!line.startsWith(PREFIX)) return undefined
  return LINE.exec(line)?.[1]
}

export function serializeAgreementEvents(keys: readonly string[]): string[] {
  return [...new Set(keys)].sort().map((key) => `${PREFIX} ${key} -->`)
}

export function agreementEventKey(id: string, record: AgreementExtractionRecord): string {
  if (record.action === "propose-retire" && record.source) return proposalEventKey(id, record.source)
  return record.source === undefined ? legacyAgreementEventKey(id, record.date) : sourceEventKey(id, record.source)
}

export function proposalEventKey(id: string, source: AgreementSourceEvent): string {
  return digest(["proposal-v1", id, source.sessionId, source.messageId])
}

export function sourceEventKey(id: string, source: AgreementSourceEvent): string {
  return digest(["source-v1", id, source.sessionId, source.messageId])
}

export function legacyAgreementEventKey(id: string, date: string): string {
  return digest(["legacy-v1", id, date])
}

export function legacyAgreementEvents(items: readonly AgreementItem[]): string[] {
  return items.flatMap((item) => (item.last === undefined ? [] : [legacyAgreementEventKey(item.id, item.last)]))
}

export function retirementReceipt(item: AgreementItem): string {
  return digest(["retirement-v1", item.id, item.at ?? item.since ?? ""])
}

function digest(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}
