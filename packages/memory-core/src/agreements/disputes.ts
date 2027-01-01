import { admitAgreement, type AdmissionContext } from "./admission"
import { locateQuote, ruleFields } from "./admission-match"
import { messageKey, messageRuleId } from "./ops"
import { project } from "./project"
import { instruction, sameProposal } from "./proposal"
import type { AgreementProposal } from "./record"
import { encode, speakerName } from "./row-fields"

// Resolve the finished extraction against one ledger, before any provisional edit can move an id.
export function agreementDisputes(
  records: AgreementProposal[],
  capacity: Omit<AdmissionContext, "evidence"> | undefined,
  now: number,
) {
  const result = new Map<AgreementProposal, string[] | null>()
  if (!capacity) return result
  const rows = project(capacity.ops, { threshold: capacity.policy.needsHumanThreshold }).rows
  const members = records.flatMap((record) => {
    const { candidate, evidence } = record
    const { action, replaces, conflictsWith, id, source } = candidate
    if (action !== "new" && action !== "extend" && action !== "restate") return []
    const target = action === "new" ? (replaces ?? conflictsWith) : id
    const row = rows.find((r) => target && r.ids.includes(target))
    const said = evidence(source.sessionId, source.messageId)
    const quote = locateQuote(candidate.quote, said?.text)
    if (!quote || said?.origin !== "person" || !said.sentAt) return []
    const fields = action === "new" && ruleFields(candidate, said.sender && speakerName(said.sender))
    const text = fields ? encode(fields) : row?.text
    if (!text) return []
    const t = Date.parse(said.sentAt)
    const key = messageKey(source.messageId, t)
    const claim = { key, t, text, id: messageRuleId(text, key), span: quote.span }
    const { outcome, checkReplacement, ops } = admitAgreement(candidate, { ...capacity, now, evidence })
    const conflict = outcome === "held_conflict"
    const change = conflict || outcome === "superseded"
    if (row && !change && outcome !== "restated" && outcome !== "repeated" && outcome !== "held_no_target") return []
    return [
      { row, record, claim, name: instruction(text), change, held: conflict && !checkReplacement && ops.length > 0 },
    ]
  })
  for (const group of Map.groupBy(members, (m) => JSON.stringify([m.claim.key, m.row?.id])).values()) {
    group.sort(
      (a, b) =>
        a.claim.span[0] - b.claim.span[0] ||
        JSON.stringify(a.record.candidate).localeCompare(JSON.stringify(b.record.candidate)),
    )
    const first = group.find((m) => m.held) ?? group[0]
    if (!first?.row || (group.length === 1 ? !first.held : !group.some((m) => m.change))) continue
    // A copy of any held clause stays held, even when it drops or changes the target.
    for (const m of members) {
      if (m.row === first.row || result.has(m.record)) continue
      const name = m.row ? m.name : { ...m.name, about: undefined }
      if (group.some((held) => sameProposal(held.claim, m.claim, held.name, name))) result.set(m.record, null)
    }
    for (const { record } of group) result.set(record, null)
    result.set(
      first.record,
      group.map((m) => m.record.candidate.quote),
    )
  }
  return result
}
