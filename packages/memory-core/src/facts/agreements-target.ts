import { agreementDisplayText } from "../agreements/render"
import { decode } from "../agreements/row-fields"
import { proposedId } from "../agreements/admission"
import { resolveAgreementTargets } from "../agreements/record"
import { conflictingStatements, extractAgreement } from "../agreements/extract-agreement"
import { needsAgreementCheck, type AgreementProposal } from "../agreements/record"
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
  const conflicts = conflictingStatements(
    records.filter((r): r is AgreementProposal => "candidate" in r),
    { ops, policy, picture: before.picture },
  )
  const breachTargets = new Map<string, string>()
  for (const record of records) {
    if (!("candidate" in record)) continue
    const { check, evidence } = record
    const parsed = resolveAgreementTargets(record.candidate, { ops, policy })
    if (typeof parsed === "string") {
      record.onRefused()
      continue
    }
    const candidate =
      parsed.action === "broken" && parsed.id ? { ...parsed, id: breachTargets.get(parsed.id) ?? parsed.id } : parsed
    const verdict = typeof check === "object" ? check.verdict : check
    const decision = extractAgreement(
      candidate,
      {
        ops,
        policy,
        evidence,
        picture: before.picture,
        independent: typeof check === "object" ? check.independent : undefined,
        missingMatter: verdict === "no_target",
      },
      verdict === "incomplete" ? "missing_limit" : conflicts.has(record) ? "conflict" : undefined,
    )
    if (
      decision.touched &&
      (verdict === "wish" || verdict === "yes" || verdict === "incomplete" || verdict === "no_target")
    ) {
      const row = project(ops, options).rules.get(decision.touched)
      if (row && record.onWish) {
        const shown = agreementDisplayText(row)
        record.onWish(row.id, row.literal ? shown : decode(shown).text)
      }
      continue
    }
    if (verdict === "wish") continue
    if (needsAgreementCheck(decision) && verdict !== "yes" && verdict !== "no_target") continue
    if (candidate.action === "new" && decision.id && ["repeated", "admitted"].includes(decision.outcome)) {
      const fresh = proposedId(candidate, evidence)
      if (fresh) breachTargets.set(fresh, decision.id)
    }
    if (candidate.action === "new" && record.onLearningBlocked) {
      if (verdict === "yes" || verdict === "no_target" || verdict === "incomplete") record.onLearningBlocked()
      continue
    }
    const { date, id } = candidate
    if (["unclear_action", "held_not_said", "held_not_person", "held_other_speaker"].includes(decision.outcome))
      record.onRefused()
    if (decision.outcome === "unknown_rule" && candidate.action === "broken" && id)
      events.push({ kind: "stale-reaffirm", id, date })
    for (const op of decision.ops)
      if (op.op === "refuse" && !op.why) events.push({ kind: "refused", text: op.text, date })
    ops.push(...decision.ops)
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
