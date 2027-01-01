import { admitBatchProposal, splitHeldExtensions } from "../agreements/disputes"
import { locateQuote } from "../agreements/admission-match"
import { proposedId } from "../agreements/admission"
import {
  BatchExtensions,
  targetScope,
  needsAgreementCheck,
  resolveAgreementTargets,
  type AgreementProposal,
} from "../agreements/record"
import { decideMessage, type AgreementMessage } from "../agreements/decide"
import { agreementEventKey } from "../agreements/events"
import { agreementId } from "../agreements/format"
import { ledgerInput, renderChange, type Images, type RequiredImages } from "../agreements/images"
import { project } from "../agreements/project"
import type { AgreementEvent, AgreementExtractionRecord, AgreementScope, AgreementsPolicy } from "../agreements/types"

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
  const original = new Set(ops.flatMap((op) => ("id" in op ? [op.id] : [])))
  const events: AgreementEvent[] = []
  const extensions = new BatchExtensions()
  const aliases = new Map<string, { id: string; scope: AgreementScope }>()
  const pending = [...records]
  for (let record = pending.shift(); record; record = pending.shift()) {
    if ("candidate" in record) {
      const { candidate: proposal, evidence } = record
      const group = typeof record.check === "object" ? record.check.group : undefined
      if (group && "kind" in group) {
        events.push(group)
        continue
      }
      const mapped = group ? { ...proposal, about: group.about } : { ...proposal }
      const verdict = typeof record.check === "object" ? record.check.verdict : record.check
      for (const field of ["id", "replaces", "conflictsWith"] as const) {
        const id = proposal[field]
        if (id) mapped[field] = aliases.get(id)?.id ?? id
      }
      const target = proposal.replaces ?? proposal.conflictsWith ?? proposal.id
      const scope = typeof record.check === "object" ? record.check.scope : target && aliases.get(target)?.scope
      const candidate = resolveAgreementTargets(extensions.resolve(mapped), { ops, policy })
      const current = scope && typeof candidate !== "string" && targetScope(candidate, { ops, policy })
      if (typeof candidate === "string" || (current && current !== scope)) {
        record.onRefused()
        continue
      }
      const decision = admitBatchProposal(
        candidate,
        {
          ops,
          policy,
          evidence,
          picture: before.picture,
          missingMatter: verdict === "no_target",
          approvedScope: typeof record.check === "object" ? (record.check.approvedScope ?? null) : null,
        },
        start,
      )
      const separate = splitHeldExtensions(record, group, decision)
      if (separate) {
        pending.unshift(...separate)
        continue
      }
      // A question or repetition at extraction can become a change against a different ledger.
      if (verdict === "bypass" && needsAgreementCheck(decision)) continue
      if (candidate.action === "new" && candidate.applies && decision.id) {
        const provisional = proposedId(candidate, evidence)
        if (provisional && !original.has(provisional))
          aliases.set(provisional, { id: decision.id, scope: candidate.applies })
      }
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
      extensions.record(candidate, decision)
      ops.push(...decision.ops)
      // A single decision can have several citations, including a question the person may decline.
      const source = group && decision.ops.find((o) => o.op === "source" || o.op === "refuse")
      if (group && source && (source.op === "source" || source.why)) {
        const text = evidence(proposal.source.sessionId, proposal.source.messageId)?.text
        for (const q of group.quotes.slice(1)) {
          const found = locateQuote(q, text)
          if (found) ops.push({ ...source, span: found.span, quote: Array.from(found.quote).slice(0, 240).join("") })
        }
      }
      continue
    }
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
