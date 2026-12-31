import { createHash } from "node:crypto"

import type { Op, RuleOp } from "./ops"
import type { AgreementExtractionRecord, AgreementSourceEvent } from "./types"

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
  return record.source === undefined ? legacyAgreementEventKey(id, record.date) : sourceEventKey(id, record.source)
}

export function sourceEventKey(id: string, source: AgreementSourceEvent): string {
  return digest(["source-v1", id, source.sessionId, source.messageId])
}

export function legacyAgreementEventKey(id: string, date: string): string {
  return digest(["legacy-v1", id, date])
}

function digest(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

// A picture can arrive before its log. The owner wins even if intake already recorded a used line.
export function releasedReceipts(ops: readonly Op[]): Set<string> {
  const released = new Set<string>()
  for (const op of ops) if (op.op === "used") released.add(op.ev)
  for (const op of ops) if ("events" in op) for (const ev of op.events ?? []) released.delete(ev)
  return released
}

export function recordReceipts(
  changes: RuleOp[],
  source: AgreementSourceEvent,
  alias: (id: string) => string | undefined,
) {
  const receipts = new Set<string>()
  for (const [i, change] of changes.entries()) {
    if (!("key" in change)) continue
    const events = new Set([sourceEventKey(change.id, source)])
    const other = alias(change.id)
    if (other) events.add(sourceEventKey(other, source))
    changes[i] = { ...change, events: [...events].sort() }
    for (const event of events) receipts.add(event)
  }
  return [...receipts]
}
