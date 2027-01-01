import { plainText } from "../display-text"
import { areas, coversArea } from "./admission-area"
import { fieldsOf, locateQuote, repeated, ruleFields, sameSpeaker } from "./admission-match"
import type { AdmissionContext } from "./admission"
import { citations } from "./questions"
import { messageKey } from "./ops"
import { project } from "./project"
import { instruction, overlaps, sameInstruction } from "./proposal"
import type { AgreementProposal, ProposalGroup } from "./record"
import { agreementDisplayText } from "./render"
import { encode, speakerName } from "./row-fields"

// Resolve the finished extraction against one ledger, before any provisional edit can move an id.
export function agreementDisputes(
  records: AgreementProposal[],
  capacity: Omit<AdmissionContext, "evidence"> | undefined,
) {
  const result = new Map<AgreementProposal, ProposalGroup | null>()
  if (!capacity) return result
  const rows = project(capacity.ops, { threshold: capacity.policy.needsHumanThreshold }).rows
  const members = records.flatMap((record) => {
    const { candidate, evidence } = record
    const { action, replaces, conflictsWith, id, source } = candidate
    const target = action === "new" ? (replaces ?? conflictsWith) : id
    const said = evidence(source.sessionId, source.messageId)
    const quote = locateQuote(candidate.quote, said?.text)
    if (!quote || said?.origin !== "person" || !said.sentAt) return []
    const from = said.sender && speakerName(said.sender)
    const fields = action === "new" ? ruleFields(candidate, from) : undefined
    const row = target ? rows.find((r) => r.ids.includes(target)) : repeated(candidate, rows, from, fields)
    if (row && !sameSpeaker(row, from)) return []
    const text = fields ? encode(fields) : row?.text
    if (!text) return []
    const key = messageKey(source.messageId, Date.parse(said.sentAt))
    return [{ record, c: candidate, key, row, target, quote, name: instruction(text) }]
  })
  members.sort((a, b) => a.quote.span[0] - b.quote.span[0] || JSON.stringify(a.c).localeCompare(JSON.stringify(b.c)))
  // At most 32 proposals. Grow each component until no further clause links to any member.
  const pending = new Set(members)
  for (const first of pending) {
    const group = new Set([first])
    pending.delete(first)
    for (const a of group) {
      for (const b of pending) {
        if (a.key !== b.key) continue
        const copy =
          (a.row || b.row) &&
          a.target !== b.target &&
          a.c.action === b.c.action &&
          a.c.applies === b.c.applies &&
          a.c.until === b.c.until &&
          JSON.stringify(a.c.except) === JSON.stringify(b.c.except) &&
          sameInstruction(a.name, b.name) &&
          overlaps(a.quote.span, b.quote.span)
        if (!(a.row && a.row === b.row) && !copy) continue
        group.add(b)
        pending.delete(b)
      }
    }
    if (group.size === 1) continue
    const parts = members.filter((m) => group.has(m))
    for (const m of group) result.set(m.record, null)
    const quotes = [...new Set(parts.map((m) => m.quote.quote))]
    if (first.row && parts.every((m) => m.row === first.row && m.c.action === "extend")) {
      const before = fieldsOf(first.row)
      const subjects = parts
        .flatMap(({ c }) => areas(c.about ?? ""))
        .map((a) => a.trim())
        .filter(Boolean)
      const added: string[] = []
      for (const area of subjects) {
        if (!coversArea(before, area) && !added.some((about) => coversArea({ ...before, about }, area)))
          added.push(area)
      }
      const about = added.find((a) => a.toLowerCase() === "everywhere") ?? (added.join(", ") || subjects[0])
      result.set(first.record, { about, quotes })
    } else {
      const rules = parts.flatMap((m) => (m.row ? [agreementDisplayText(m.row)] : []))
      result.set(first.record, {
        kind: "contradiction",
        date: first.c.date,
        sessionId: first.c.source.sessionId,
        rules: citations(rules),
        quotes: citations(quotes.map(plainText)),
      })
    }
  }
  return result
}
