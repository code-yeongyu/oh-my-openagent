import { admitAgreement, proposedId } from "../agreements/admission"
import {
  BatchExtensions,
  targetFields,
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

export function agreementMessageOf(record: AgreementExtractionRecord): AgreementMessage | undefined {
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
  const extensions = new BatchExtensions()
  const aliases = new Map<string, { id: string; scope: AgreementScope }>()
  for (const record of records) {
    if ("candidate" in record) {
      const { candidate: proposal, evidence } = record
      const mapped = { ...proposal }
      const checked = typeof record.check === "object" ? record.check : undefined
      const verdict = checked?.verdict ?? record.check
      const scopes = { ...checked?.scopes }
      for (const field of targetFields) {
        const target = proposal[field]
        const alias = target && aliases.get(target)
        if (alias) {
          mapped[field] = alias.id
          scopes[field] ??= alias.scope
        }
      }
      const candidate = resolveAgreementTargets(extensions.resolve(mapped), { ops, policy })
      if (typeof candidate === "string") {
        record.onRefused()
        continue
      }
      const decision = admitAgreement(candidate, {
        ops,
        policy,
        evidence,
        picture: before.picture,
        missingMatter: verdict === "no_target",
      })
      // Admission changes the entire joined row. Resolve all ids first, even if the
      // provisional id itself survived a concurrent change of scope.
      if (decision.outcome !== "unknown_rule" && Object.keys(scopes).length) {
        const view = project(ops, options)
        const rows = [...view.rows, ...view.evicted, ...view.retired]
        const matches = targetFields.every((field) => {
          const scope = scopes[field],
            id = candidate[field]
          if (!scope) return true
          const row = id && rows.find((row) => row.ids.includes(id))
          return row && row.scope === scope && row.ids.every((key) => view.rules.get(key)?.scope === scope)
        })
        if (!matches) {
          record.onRefused()
          continue
        }
      }
      // A question or repetition at extraction can become a change against a different ledger.
      if (verdict === "bypass" && needsAgreementCheck(decision)) continue
      if (candidate.action === "new" && candidate.applies && decision.id) {
        const provisional = proposedId(candidate, evidence)
        if (
          provisional &&
          (provisional === decision.id || !ops.some((op, i) => i < start && "id" in op && op.id === provisional))
        )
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
