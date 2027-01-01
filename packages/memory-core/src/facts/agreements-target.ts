import { planMessage, messageBatches } from "../agreements/plan-message"
import { BatchTargets, type AgreementProposal } from "../agreements/record"
import { decideMessage, type AgreementMessage } from "../agreements/decide"
import { agreementEventKey } from "../agreements/events"
import { agreementId } from "../agreements/format"
import { ledgerInput, renderChange, type Images, type RequiredImages } from "../agreements/images"
import { project } from "../agreements/project"
import type { AgreementEvent, AgreementExtractionRecord, AgreementsPolicy } from "../agreements/types"

function agreementMessageOf(record: AgreementExtractionRecord): AgreementMessage | undefined {
  const { source } = record
  if (!source?.sentAt) return
  const base = { source, sentAt: source.sentAt, ...(source.speaker && { speaker: source.speaker }) }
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
  records: readonly (AgreementExtractionRecord | AgreementProposal)[],
  policy: AgreementsPolicy,
): { images?: RequiredImages; events: AgreementEvent[] } {
  const options = { threshold: policy.needsHumanThreshold, limit: policy.maxItems }
  const { ops } = ledgerInput(before)
  const start = ops.length
  const events: AgreementEvent[] = []
  const targets = new BatchTargets(ops)
  const proposals = records.filter((r): r is AgreementProposal => "candidate" in r)
  for (const batch of messageBatches(proposals)) {
    const mapped = batch.map((r) => ({ ...r, candidate: targets.resolve(r.candidate) }))
    for (const { candidate, decision, records: members, event } of planMessage(mapped, {
      ops,
      policy,
      picture: before.picture,
      now: Date.now(),
    })) {
      if (event) {
        events.push(event)
        continue
      }
      const record = members[0]
      if (!record) continue
      const { date, id } = candidate
      if (
        decision.outcome === "unclear_action" ||
        (decision.outcome === "unknown_rule" && candidate.action === "extend") ||
        decision.outcome === "held_not_said" ||
        decision.outcome === "held_not_person" ||
        decision.outcome === "held_other_speaker"
      )
        record.onRefused()
      if (decision.outcome === "unknown_rule" && candidate.action === "broken" && id)
        events.push({ kind: "stale-reaffirm", id, date })
      for (const op of decision.ops) {
        if (op.op === "refuse" && !op.why) events.push({ kind: "refused", text: op.text, date })
        if (op.op === "evict") {
          const item = project(ops, options).rules.get(op.id)
          if (item) events.push({ kind: "evicted", item, date, forText: candidate.text ?? "" })
        }
      }
      for (const member of members) targets.record(member.candidate, decision, member.evidence)
      ops.push(...decision.ops)
    }
  }
  for (const record of records) {
    if ("candidate" in record) continue
    const message = agreementMessageOf(record)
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
  }
  if (ops.length === start) return { events }
  const images = renderChange(before, { ops: ops.slice(start) }, options.threshold)
  return { images, events }
}
