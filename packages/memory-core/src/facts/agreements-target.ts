import { decideMessage, type AgreementMessage } from "../agreements/decide"
import { agreementEventKey } from "../agreements/events"
import { agreementId, parseAgreementsLedger } from "../agreements/format"
import { ledgerInput, renderChange, type Images, type RequiredImages } from "../agreements/images"
import { agreementItemsOf, renderAgreementsFile } from "../agreements/ledger-file"
import { applyAgreementRecords, type AgreementEvent } from "../agreements/mutate"
import type { RuleOp } from "../agreements/ops"
import { project } from "../agreements/project"
import type { AgreementExtractionRecord, AgreementsPolicy } from "../agreements/types"
import { parseMemoryFile } from "../memfs"

function messageOf(record: AgreementExtractionRecord): AgreementMessage | undefined {
  const { source } = record
  if (!source?.sentAt) return
  const base = { source, sentAt: source.sentAt }
  switch (record.action) {
    case "new":
      return { ...base, op: "instruction", text: record.text, scope: record.applies }
    case "reaffirm":
      return { ...base, op: "breach", id: record.id, text: record.text }
    case "propose-retire":
      return { ...base, op: "propose", id: record.id, reason: record.reason }
  }
}

export function renderAgreementsTarget(
  before: Images,
  records: readonly AgreementExtractionRecord[],
  policy: AgreementsPolicy,
): { images?: RequiredImages; events: AgreementEvent[] } {
  const options = { threshold: policy.needsHumanThreshold, limit: policy.maxItems }
  const { ops, migration } = ledgerInput(before)
  const additions: RuleOp[] = []
  const receipts: string[] = []
  const events: AgreementEvent[] = []
  for (const record of records) {
    const message = messageOf(record)
    if (!message) continue
    const decision = decideMessage(ops, message, options, before.picture)
    const { date } = record
    if (record.action === "new") {
      const { text } = record
      if (decision.outcome === "refuse") {
        events.push({ kind: "refused", text, date, eventKey: agreementEventKey(agreementId(text), record) })
      }
      for (const op of decision.ops) {
        if (op.op !== "evict") continue
        const item = project(ops, options).rules.get(op.id)
        if (item) events.push({ kind: "evicted", item, date, forText: text })
      }
    } else if (record.action === "reaffirm" && !decision.ops.length) {
      const state = project(ops, options).rules.get(record.id)?.state
      if (state !== "live" && state !== "evicted") events.push({ kind: "stale-reaffirm", id: record.id, date })
    }
    ops.push(...decision.ops)
    additions.push(...decision.ops)
    receipts.push(...decision.receipts ?? [])
  }
  if (!additions.length && (!migration.length || !records.some(messageOf))) return { events }
  const images = renderChange(before, { ops: additions, receipts }, options.threshold)
  return { images, events }
}

// Only pre-source recovery envelopes require replay with the released, date-based receipt scheme.
export function renderAgreementsContent(
  existing: string | undefined,
  records: readonly AgreementExtractionRecord[],
  policy: AgreementsPolicy,
) {
  const priorReceipts = existing === undefined ? [] : parseAgreementsLedger(parseMemoryFile(existing).body).receipts
  const { items, events, receipts } = applyAgreementRecords(agreementItemsOf(existing), records, policy, priorReceipts)
  const content = renderAgreementsFile(existing, items, receipts)
  return { content: content === existing ? undefined : content, events }
}
