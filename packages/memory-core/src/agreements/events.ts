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

// Only digests claimed by every copy of a message on a rule can displace a released receipt.
export function releasedReceipts(ops: readonly Op[]) {
  const used = new Set<string>()
  for (const op of ops) if (op.op === "used") used.add(op.ev)
  const released = new Set(used)
  const shared = new Map<string, Set<string>>()
  for (const op of ops) {
    if (!("events" in op) || !op.events) continue
    const key = JSON.stringify([op.id, op.key])
    const events = new Set(op.events)
    shared.set(key, shared.get(key)?.intersection(events) ?? events)
  }
  for (const events of shared.values()) for (const ev of events) released.delete(ev)
  return { used, released }
}

export function recordReceipts(
  changes: RuleOp[],
  source: AgreementSourceEvent,
  used: ReadonlySet<string>,
  alias: (id: string) => string | undefined,
) {
  const receipts = new Set<string>()
  for (const [i, change] of changes.entries()) {
    if (!("key" in change)) continue
    const events = new Set([sourceEventKey(change.id, source)])
    const other = alias(change.id)
    if (other) events.add(sourceEventKey(other, source))
    changes[i] = { ...change, events: [...events].filter((ev) => !used.has(ev)).sort() }
    for (const event of events) receipts.add(event)
  }
  return [...receipts]
}
