import { capacityChanges } from "./decide"
import { plainText } from "../display-text"
import {
  admitAgreement,
  checkExit,
  type AdmissionContext,
  type AdmissionResult,
  type AgreementCandidate,
} from "./admission"
import { areas, coversArea } from "./admission-area"
import { clashes, fieldsOf, locateQuote, plain, ruleFields } from "./admission-match"
import { normalizeAgreementText } from "./format"
import type { Op } from "./ops"
import { project, type Row } from "./project"
import { overlaps } from "./proposal"
import { citations, question } from "./questions"
import { resolveAgreementTargets, needsAgreementCheck, type AgreementProposal } from "./record"
import { agreementDisplayText } from "./render"
import { decode, speakerName } from "./row-fields"
import type { AgreementEvent, AgreementScope } from "./types"

type Base = Pick<AdmissionContext, "ops" | "picture" | "policy"> & { now: number }
type Plan = {
  records: AgreementProposal[]
  candidate: AgreementCandidate
  scope?: AgreementScope
  decision: AdmissionResult
  quotes: string[]
  event?: Extract<AgreementEvent, { kind: "contradiction" }>
}

export function messageBatches(records: readonly AgreementProposal[]) {
  return Map.groupBy(records, ({ candidate: { source } }) => source.messageId).values()
}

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

const items = (about = "") => areas(about).map(plain).filter(Boolean)
const intersects = <T>(a: T[], b: T[]) => a.some((x) => b.includes(x))

// Every member is evaluated on the same snapshot. Only the finished decisions leave this function.
export function planMessage(records: readonly AgreementProposal[], base: Base): Plan[] {
  const options = { threshold: base.policy.needsHumanThreshold }
  const { now } = base
  const policy = { ...base.policy, maxItems: Number.MAX_SAFE_INTEGER }
  const view = project(base.ops, options)
  const rows = [...view.rows, ...view.evicted, ...view.retired]
  const result: Plan[] = []
  const members = records.flatMap((record) => {
    // Invalid evidence stays out of the groups. Keep the outcome for the writer's refusal diagnostics.
    function refuse(outcome: AdmissionResult["outcome"]) {
      result.push({ candidate: record.candidate, records: [record], quotes: [], decision: { outcome, ops: [] } })
      return []
    }
    const { evidence, check } = record
    const c = resolveAgreementTargets(record.candidate, base)
    if (typeof c === "string") return refuse("unclear_action")
    const said = evidence(c.source.sessionId, c.source.messageId)
    const place = locateQuote(c.quote, said?.text)
    if (!place || !said) return refuse("held_not_said")
    if (said.origin === "agent") return refuse("held_not_person")
    const from = said.sender && speakerName(said.sender)
    const context = { ...base, now, policy, evidence }
    const decision = admitAgreement(c, context)
    const { ops, outcome, id } = decision
    if (outcome === "unclear_action" || outcome === "held_other_speaker") return refuse(outcome)
    const hold = ops.find((o) => o.op === "refuse")
    const change = ops.find((o): o is Extract<Op, { op: "new" | "again" }> => o.op === "new" || o.op === "again")
    const repeat = outcome === "restated" || outcome === "repeated"
    const target = c.replaces ?? c.conflictsWith ?? c.id
    const row = rows.find((r) => r.ids.includes(target ?? hold?.target ?? (repeat ? id : undefined) ?? ""))
    const scope = target ? row?.scope : undefined
    if (scope && typeof check === "object" && check.scope && scope !== check.scope) return refuse("unclear_action")
    const text = change?.text ?? hold?.text
    const fields = text ? decode(text) : c.action === "new" ? ruleFields(c, from) : row && fieldsOf(row)
    const ids = ops.flatMap((o) => ("id" in o && o.op !== "evict" && o.op !== "source" ? [o.id] : [])).sort()
    const key = JSON.stringify([
      outcome,
      ids,
      id,
      hold?.target,
      text && normalizeAgreementText(text),
      change?.scope,
      c.reason,
    ])
    const priority = repeat ? 0 : hold?.why === "conflict" ? 1 : row ? 2 : 3
    return [{ record, c, context, place, decision, scope, row, fields, change, ids, key, priority }]
  })
  type Member = (typeof members)[number]
  const order = (a: Member, b: Member) =>
    a.place.span[0] - b.place.span[0] ||
    byText(a.place.quote, b.place.quote) ||
    byText(a.row?.text ?? "", b.row?.text ?? "") ||
    byText(JSON.stringify(a.c), JSON.stringify(b.c))
  const overlap = (a: Member, b: Member) => overlaps(a.place.span, b.place.span)
  const careful = (a: Member, b: Member) =>
    Number(a.decision.outcome === "held_no_target") - Number(b.decision.outcome === "held_no_target") ||
    a.priority - b.priority ||
    b.place.quote.length - a.place.quote.length ||
    byText(a.c.text ?? "", b.c.text ?? "") ||
    byText(JSON.stringify(a.c), JSON.stringify(b.c))
  const connected = (a: Member, b: Member) => {
    if ((a.row && a.row === b.row) || intersects(a.ids, b.ids)) return true
    if (!a.fields || !b.fields || plain(a.fields.text) !== plain(b.fields.text)) return false
    if (a.change && b.change && clashes(a.change, b.fields)) return true
    if (!overlap(a, b)) return false
    if (a.row && b.row)
      return (
        a.c.action === "extend" &&
        b.c.action === "extend" &&
        items(a.c.about).sort().join() === items(b.c.about).sort().join()
      )
    return !a.fields.about || !b.fields.about || intersects(items(a.fields.about), items(b.fields.about))
  }
  function emit(first: Member, parts: Member[], candidate = first.c, initial = first.decision) {
    const { context, scope } = first
    const check = first.record.check
    const verdict = typeof check === "object" ? check.verdict : check
    const approvedScope = typeof check === "object" ? check.approvedScope : undefined
    if (
      needsAgreementCheck(initial) &&
      parts.some((m) => {
        const answer = m.record.check
        return (
          answer === "bypass" ||
          (typeof answer === "object" &&
            (answer.verdict === "bypass" || (answer.joined && answer.joined !== candidate.about)))
        )
      })
    )
      return
    let decision = initial
    if (verdict === "no_target" || (check && initial.scopeChange && approvedScope !== initial.scopeChange))
      decision = admitAgreement(candidate, {
        ...context,
        missingMatter: verdict === "no_target",
        approvedScope: approvedScope ?? null,
      })
    const places = [...new Map(parts.map((m) => [m.place.quote, m.place])).values()]
    if (places.length > 1) {
      const ops = [...decision.ops]
      for (const place of places.slice(1))
        for (const op of decision.ops) {
          if (op.op === "source" || (op.op === "refuse" && op.quote))
            ops.push({ ...op, span: place.span, quote: Array.from(place.quote).slice(0, 240).join("") })
        }
      decision = { ...decision, ops }
    }
    // Once both readings lack a subject, one question at this place is enough (D17a).
    if (
      decision.outcome === "held_no_target" &&
      result.some(
        (p) =>
          p.decision.outcome === "held_no_target" && p.quotes.some((q) => places.some((place) => q === place.quote)),
      )
    )
      return
    result.push({ candidate, decision, records: parts.map((m) => m.record), scope, quotes: places.map((p) => p.quote) })
  }
  function extensions(parts: Member[], row: Row) {
    const before = fieldsOf(row)
    const added = new Map<string, string>()
    const extra = parts.filter((m) => areas(m.c.about ?? "").some((a) => !coversArea(before, a)))
    const first = extra[0]
    if (!first) return false
    for (const m of extra)
      for (const a of areas(m.c.about ?? ""))
        if (!coversArea(before, a) && !added.has(plain(a))) added.set(plain(a), a.trim())
    if (extra.length === 1) {
      emit(first, extra)
      return true
    }
    const candidate = { ...first.c, about: added.get("everywhere") ?? [...added.values()].join(", ") }
    const decision = admitAgreement(candidate, first.context)
    if (decision.outcome.startsWith("held_")) {
      for (const m of extra) {
        const written = m.change
        const held = written
          ? question(
              "conflict",
              written.text,
              { messageId: m.c.source.messageId, t: written.t, quote: m.place.quote, span: m.place.span },
              base.ops,
              row.id,
            )
          : m.decision
        emit(m, [m], m.c, held)
      }
    } else emit(first, extra, candidate, decision)
    return true
  }
  for (const group of components(members.sort(order), connected)) {
    const readings = components(
      group,
      (a, b) =>
        overlap(a, b) &&
        !(
          a.row === b.row &&
          a.c.action === "extend" &&
          b.c.action === "extend" &&
          !intersects(items(a.c.about), items(b.c.about))
        ),
    )
    const parts = readings.map((r) => r.reduce((x, y) => (careful(x, y) <= 0 ? x : y))).sort(order)
    const first = parts[0]
    if (!first) continue
    if (parts.every((m) => m.key === first.key)) {
      if (!first.record.check && first.decision.outcome === "admitted" && parts.length > 1)
        for (const m of parts) emit(m, [m])
      else emit(first, parts)
      continue
    }
    if (
      parts.length > 1 &&
      first.row &&
      parts.every((m) => m.row === first.row && m.c.action === "extend") &&
      extensions(parts, first.row)
    )
      continue
    const { date, source } = first.c
    const rules = group.flatMap((m) =>
      m.row ? [agreementDisplayText(m.row)] : m.fields ? [plainText(m.fields.text)] : [],
    )
    result.push({
      candidate: first.c,
      records: group.map((m) => m.record),
      quotes: [],
      decision: { outcome: "repeated", ops: [] },
      event: {
        kind: "contradiction",
        date,
        sessionId: source.sessionId,
        rules: citations(rules),
        quotes: citations(parts.map((m) => plainText(m.place.quote))),
      },
    })
  }
  // Capacity sees all the protected ids. A capacity decision never supplies evidence to another proposal.
  const protectedIds = new Set(result.flatMap((p) => p.decision.ops.flatMap((o) => ("id" in o ? [o.id] : []))))
  const prior = [...base.ops]
  // Only confirmed questions can affect a different group at the exit.
  const holds = records.some((r) => r.check)
    ? result.flatMap((p) => p.decision.ops.filter((o) => o.op === "refuse" && o.why))
    : []
  for (const plan of result) {
    const {
      candidate,
      decision,
      records: [record],
    } = plan
    if (!record || !decision.ops.length) continue
    const write = decision.ops.find(
      (o): o is Extract<Op, { op: "new" | "again" }> => o.op === "new" || o.op === "again",
    )
    const item = write ?? decision.ops.find((o) => o.op === "source")
    if (!item) continue
    const said = record.evidence(candidate.source.sessionId, candidate.source.messageId)
    const from = said?.sender && speakerName(said.sender)
    if (write && (base.picture || base.ops.length + records.length >= base.policy.maxItems)) {
      const overflow = capacityChanges(
        prior,
        project(prior, options),
        project([...prior, ...decision.ops], options),
        write,
        { limit: base.policy.maxItems, now, picture: base.picture, touched: protectedIds, linked: true },
      )
      if (overflow?.outcome === "refuse") plan.decision = { outcome: "held_ledger_full", ops: overflow.ops }
      else if (overflow) plan.decision = { ...decision, ops: [...decision.ops, ...overflow.ops] }
    }
    if (
      (holds.length || decision !== plan.decision || plan.quotes.length > 1) &&
      plan.decision.outcome !== "held_ledger_full"
    ) {
      const final = checkExit(
        candidate,
        { ...base, ops: [...base.ops, ...holds], now, evidence: record.evidence },
        plan.decision,
        from,
        view,
      )
      if (final === false && write) {
        const target = candidate.replaces ?? candidate.id ?? candidate.conflictsWith
        const sources = plan.decision.ops.filter((o) => o.op === "source")
        const questions = sources.flatMap((o) =>
          o.span && o.quote
            ? question(
                "conflict",
                write.text,
                { messageId: candidate.source.messageId, t: write.t, quote: o.quote, span: o.span },
                base.ops,
                target,
              ).ops
            : [],
        )
        plan.decision = { outcome: "held_conflict", ops: questions }
      }
    }
    prior.push(...plan.decision.ops)
  }
  return result
}
