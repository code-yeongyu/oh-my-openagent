import { plainText } from "../display-text"
import { areas, coversArea } from "./admission-area"
import { fieldsOf, locateQuote, repeated, ruleFields, sameSpeaker } from "./admission-match"
import { admitAgreement, type AdmissionContext, type AdmissionResult, type AgreementCandidate } from "./admission"
import { citations } from "./questions"
import { messageKey } from "./ops"
import { project } from "./project"
import { instruction, overlaps, sameInstruction } from "./proposal"
import type { AgreementProposal, ProposalGroup } from "./record"
import { agreementDisplayText } from "./render"
import { encode, speakerName } from "./row-fields"

// At most 32 proposals. Include every link, even when a later clause connects two earlier ones.
function components<T>(items: T[], linked: (a: T, b: T) => boolean) {
  const pending = new Set(items)
  const groups: T[][] = []
  for (const first of pending) {
    const group = new Set([first])
    pending.delete(first)
    for (const a of group)
      for (const b of pending)
        if (linked(a, b)) {
          group.add(b)
          pending.delete(b)
        }
    groups.push(items.filter((item) => group.has(item)))
  }
  return groups
}

function byText(a: string, b: string) {
  return a === b ? 0 : a < b ? -1 : 1
}

function areaKey(subject = "") {
  return JSON.stringify(
    [...new Set(areas(subject).map((area) => area.trim().toLowerCase().replace(/\s+/gu, " ")))].sort(),
  )
}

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
  type Member = (typeof members)[number]
  const overlap = (a: Member, b: Member) => overlaps(a.quote.span, b.quote.span)
  function priority({ c, row, record, target }: Member) {
    if (row && capacity) {
      const decision = admitAgreement(c, { ...capacity, evidence: record.evidence })
      if (
        (decision.outcome === "restated" || decision.outcome === "repeated") &&
        decision.id &&
        row.ids.includes(decision.id)
      )
        return 0
    }
    return c.conflictsWith ? 1 : target ? 2 : 3
  }
  const careful = (a: Member, b: Member) =>
    priority(a) - priority(b) ||
    b.quote.quote.length - a.quote.quote.length ||
    byText(a.c.text ?? "", b.c.text ?? "") ||
    byText(JSON.stringify(a.c), JSON.stringify(b.c))
  members.sort((a, b) => a.quote.span[0] - b.quote.span[0])
  const groups = components(members, (a, b) => {
    if (a.key !== b.key) return false
    if (a.row && a.row === b.row) return true
    return (
      !!(a.row || b.row) &&
      a.target !== b.target &&
      a.c.action === b.c.action &&
      a.c.applies === b.c.applies &&
      a.c.until === b.c.until &&
      JSON.stringify(a.c.except) === JSON.stringify(b.c.except) &&
      (a.c.action !== "extend" || areaKey(a.c.about) === areaKey(b.c.about)) &&
      sameInstruction(a.name, b.name) &&
      overlap(a, b)
    )
  })
  for (const group of groups) {
    if (group.length === 1) continue
    for (const m of group) result.set(m.record, null)
    const parts = components(group, overlap)
      .map((readings) => readings.reduce((best, next) => (careful(best, next) <= 0 ? best : next)))
      .sort((a, b) => a.quote.span[0] - b.quote.span[0])
    const first = parts[0]
    if (!first) continue
    if (parts.length === 1) {
      result.delete(first.record)
      continue
    }
    const quotes = parts.map((m) => m.quote.quote)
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
      const decision = admitAgreement({ ...first.c, about }, { ...capacity, evidence: first.record.evidence })
      if (decision.outcome.startsWith("held_")) {
        for (const part of parts) result.delete(part.record)
      } else result.set(first.record, { about, quotes, additions: parts.map((p) => p.c) })
    } else {
      const rules = group.flatMap((m) => (m.row ? [agreementDisplayText(m.row)] : []))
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

// Admission can change between confirmation and the locked write. Each held addition needs its own evidence.
export function splitHeldExtensions(
  record: AgreementProposal,
  group: ProposalGroup | undefined,
  decision: AdmissionResult,
) {
  if (!group || "kind" in group || !decision.outcome.startsWith("held_")) return
  const check =
    typeof record.check === "object" ? { verdict: record.check.verdict, scope: record.check.scope } : record.check
  return group.additions?.map((candidate) => ({ ...record, candidate, check }))
}

// A second addition can ask the very same question at a disjoint position.
// Preserve both pieces of evidence under that id, even if the first one already blocked it.
export function admitBatchProposal(candidate: AgreementCandidate, context: AdmissionContext, start: number) {
  const result = admitAgreement(candidate, context)
  if (candidate.action !== "extend" || result.ops.length || !result.id || !result.outcome.startsWith("held_"))
    return result
  if (!context.ops.slice(start).some((op) => op.op === "refuse" && op.id === result.id)) return result
  const alone = admitAgreement(candidate, { ...context, ops: context.ops.slice(0, start) })
  return alone.id === result.id && alone.outcome === result.outcome ? alone : result
}
