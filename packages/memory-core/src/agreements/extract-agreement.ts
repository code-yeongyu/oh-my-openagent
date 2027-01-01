import { admitAgreement, type AdmissionContext, type AdmissionResult, type AgreementCandidate } from "./admission"
import { fieldsOf, locateQuote, ruleFields, sameSpeaker } from "./admission-match"
import { meaning, satisfies, touch } from "./meaning"
import { sharesInstructionWord } from "./admission-area"
import { project, type Row } from "./project"
import { question } from "./questions"
import type { AgreementProposal } from "./record"
import { encode, ended, speakerName } from "./row-fields"

type Extraction = AdmissionResult & { readonly touched?: string; readonly general?: { row: Row; key: string } }

// Old proposal files can describe edits. They have no authority to perform them.
export function extractAgreement(
  candidate: AgreementCandidate,
  context: AdmissionContext & { independent?: readonly string[] },
  reason?: "conflict" | "missing_limit",
): Extraction {
  if (candidate.action === "broken") return admitAgreement(candidate, context)
  const none = (outcome: AdmissionResult["outcome"]): Extraction => ({ outcome, ops: [] })
  const { sessionId, messageId } = candidate.source
  const said = context.evidence(sessionId, messageId)
  const place = locateQuote(candidate.quote, said?.text)
  if (!said || !place) return none("held_not_said")
  const t = Date.parse(said.sentAt ?? "")
  if (said.origin !== "person" || !Number.isFinite(t)) {
    return candidate.action === "new" && !candidate.replaces && !candidate.id && !candidate.conflictsWith
      ? admitAgreement(candidate, context)
      : none("held_not_person")
  }

  if (candidate.replaces || candidate.conflictsWith) return none("repeated")
  const from = said.sender && speakerName(said.sender)
  const view = project(context.ops, { threshold: context.policy.needsHumanThreshold })
  const rows = [...view.rows, ...view.evicted, ...view.retired].filter((r) => sameSpeaker(r, from))
  if (candidate.action === "change" || (candidate.action === "new" && candidate.id)) {
    const row = rows.find((r) => r.ids.includes(candidate.id ?? ""))
    return row ? { ...none("held_conflict"), touched: row.id } : none("unknown_rule")
  }
  if (candidate.action !== "new") return none("repeated")
  const fields = ruleFields(candidate, from)
  if (!fields || candidate.until === "task" || ended(fields, context.now ?? Date.now())) return none("held_task_only")
  const proposed = meaning(fields, candidate.applies)
  const same = rows.find((r) => satisfies(meaning(fieldsOf(r), r.scope), proposed))
  if (same) return { ...none("repeated"), id: same.id }
  const other = rows.find((r) => touch(meaning(fieldsOf(r)), proposed))
  if (other) return { ...none("held_conflict"), touched: other.id }
  for (const row of view.rows) {
    if (!sameSpeaker(row, from) || ended(row, context.now ?? Date.now())) continue
    const prior = meaning(fieldsOf(row))
    if (prior.about.length || !sharesInstructionWord(prior.text, proposed.text)) continue
    const key = JSON.stringify([row.id, prior, row.scope])
    if (!context.independent?.includes(key)) return { ...none("held_conflict"), touched: row.id, general: { row, key } }
  }
  if (reason) return question(reason, encode(fields), { messageId, t, ...place }, context.ops)
  const decision = admitAgreement(candidate, context)
  if (decision.ops.some((op) => op.op === "evict")) return none("held_ledger_full")
  if (decision.ops.some((op) => op.op !== "new" && op.op !== "source" && op.op !== "used" && op.op !== "refuse"))
    return { ...none("repeated"), id: decision.id }
  return decision
}

export function conflictingStatements(
  records: readonly AgreementProposal[],
  context: Pick<AdmissionContext, "ops" | "policy" | "picture">,
) {
  const fresh = records.flatMap((record) => {
    const { candidate: c, evidence, check } = record
    if ((typeof check === "object" ? check.verdict : check) !== "yes" || c.action !== "new") return []
    if (
      extractAgreement(c, {
        ...context,
        evidence,
        independent: typeof check === "object" ? check.independent : undefined,
      }).outcome !== "admitted"
    )
      return []
    const fields = ruleFields(c, undefined)
    return fields ? [{ record, subject: meaning(fields, c.applies), source: c.source }] : []
  })
  const conflicts = new Set<AgreementProposal>()
  for (const a of fresh)
    for (const b of fresh) {
      if (a.source.sessionId !== b.source.sessionId || a.source.messageId !== b.source.messageId) continue
      if (touch(a.subject, b.subject) && !(satisfies(a.subject, b.subject) && satisfies(b.subject, a.subject)))
        conflicts.add(a.record)
    }
  return conflicts
}
