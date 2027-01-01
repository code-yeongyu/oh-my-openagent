import { capacityChanges } from "./decide"
import { plainText } from "../display-text"
import {
  admitAgreement,
  checkExit,
  type AdmissionContext,
  type AdmissionResult,
  type AgreementCandidate,
} from "./admission"
import { clashes } from "./admission-area"
import { fieldsOf, locateQuote, ruleFields } from "./admission-match"
import { areas, items, meaning, sameItems, satisfies } from "./meaning"
import type { Op } from "./ops"
import { project, type Row } from "./project"
import { overlaps } from "./proposal"
import { citations, question } from "./questions"
import { proposalMessage, resolveAgreementTargets, needsAgreementCheck, type AgreementProposal } from "./record"
import { agreementDisplayText } from "./render"
import { decode, speakerId, speakerName } from "./row-fields"
import type { AgreementEvent, AgreementScope } from "./types"

type Base = Pick<AdmissionContext, "ops" | "picture" | "policy"> & { now: number; confirming?: boolean }
type Plan = {
  records: AgreementProposal[]
  candidate: AgreementCandidate
  scope?: AgreementScope
  decision: AdmissionResult
  quotes: string[]
  event?: Extract<AgreementEvent, { kind: "contradiction" }>
}

export function messageBatches(records: readonly AgreementProposal[]) {
  return Map.groupBy(records, ({ candidate, evidence }) => proposalMessage(candidate, evidence)).values()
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

const intersects = <T>(a: T[], b: T[]) => a.some((x) => b.includes(x))

// Every member is evaluated on the same snapshot. Only the finished decisions leave this function.
export function planMessage(records: readonly AgreementProposal[], base: Base): Plan[] {
  const options = { threshold: base.policy.needsHumanThreshold }
  const { now } = base
  const policy = { ...base.policy, maxItems: Number.MAX_SAFE_INTEGER }
  const view = project(base.ops, options)
  const rows = [...view.rows, ...view.evicted, ...view.retired]
  const result: Plan[] = []
  function judge(record: AgreementProposal) {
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
    if (outcome === "unknown_rule") return refuse(outcome)
    const target = c.replaces ?? c.conflictsWith ?? c.id
    const row = rows.find((r) => r.ids.includes(target ?? hold?.target ?? (repeat ? id : undefined) ?? ""))
    const scope = target ? row?.scope : undefined
    if (scope && typeof check === "object" && check.scope && scope !== check.scope) return refuse("unclear_action")
    const text = change?.text ?? hold?.text
    const fields = text ? decode(text) : c.action === "new" ? ruleFields(c, from) : row && fieldsOf(row)
    const ids = ops.flatMap((o) => ("id" in o && o.op !== "evict" && o.op !== "source" ? [o.id] : [])).sort()
    // A fresh id embeds the spelling of the list. Existing ids must still match exactly.
    const fresh = change?.op === "new" || !!hold
    const normalized = fields && meaning(fields, change?.scope)
    const affected =
      fresh && fields ? ids.map((other) => (other === id ? JSON.stringify(meaning(fields)) : other)) : ids
    const key = JSON.stringify([
      outcome,
      fresh ? ids.filter((other) => other !== id) : ids,
      fresh ? undefined : id,
      hold?.target,
      text && normalized,
      c.reason,
    ])
    const priority = repeat ? 0 : hold?.why === "conflict" ? 1 : row ? 2 : 3
    return [
      {
        record,
        c,
        normalized,
        repeat,
        from,
        context,
        place,
        decision,
        scope,
        row,
        fields,
        change,
        ids: affected,
        key,
        priority,
      },
    ]
  }
  const members = records.flatMap(judge)
  type Member = (typeof members)[number]
  // An unwritten proposal (for example an unknown speaker's extension) has no operation
  // to tell it apart. Use the submitted meaning before breaking a spelling tie.
  const submitted = (c: AgreementCandidate) =>
    JSON.stringify({ ...c, ...meaning({ ...c, text: c.text ?? "" }, c.applies) })
  const byContent = (a: Member, b: Member) =>
    byText(a.key, b.key) || byText(submitted(a.c), submitted(b.c)) || byText(JSON.stringify(a.c), JSON.stringify(b.c))
  const order = (a: Member, b: Member) =>
    a.place.span[0] - b.place.span[0] || byText(a.place.quote, b.place.quote) || byContent(a, b)
  const overlap = (a: Member, b: Member) => overlaps(a.place.span, b.place.span)
  const careful = (a: Member, b: Member) =>
    Number(a.decision.outcome === "held_no_target") - Number(b.decision.outcome === "held_no_target") ||
    a.priority - b.priority ||
    b.place.quote.length - a.place.quote.length ||
    byText(a.c.text ? (a.normalized?.text ?? "") : "", b.c.text ? (b.normalized?.text ?? "") : "") ||
    byContent(a, b)
  const connected = (a: Member, b: Member) => {
    if ((a.row && a.row === b.row) || intersects(a.ids, b.ids)) return true
    if (!a.fields || !b.fields || a.normalized?.text !== b.normalized?.text) return false
    if (a.change && b.change && clashes(a.change, b.fields)) return true
    if (!overlap(a, b)) return false
    if (a.row && b.row)
      return a.c.action === "extend" && b.c.action === "extend" && sameItems(items(a.c.about), items(b.c.about))
    return !a.fields.about || !b.fields.about || intersects(items(a.fields.about), items(b.fields.about))
  }
  function emit(first: Member, parts: Member[], candidate = first.c, initial = first.decision) {
    const { context, scope } = first
    const check = first.record.check
    const verdict = typeof check === "object" ? check.verdict : check
    const approvedScope = typeof check === "object" ? check.approvedScope : undefined
    if (
      !base.confirming &&
      !check &&
      initial.ops.some((op) => op.op === "again" && view.rules.get(op.id)?.state !== "live")
    )
      return
    if (
      needsAgreementCheck(initial) &&
      parts.some((m) => {
        const answer = m.record.check
        return (
          answer === "bypass" ||
          (typeof answer === "object" &&
            (answer.verdict === "bypass" ||
              (answer.joined && !sameItems(items(answer.joined), items(candidate.about)))))
        )
      })
    )
      return
    let decision = initial
    if (verdict === "no_target" || (!base.confirming && initial.scopeChange && approvedScope !== initial.scopeChange))
      decision = admitAgreement(candidate, {
        ...context,
        missingMatter: verdict === "no_target",
        approvedScope: approvedScope ?? null,
      })
    const places = [...new Map([first, ...parts].map((m) => [m.place.quote, m.place])).values()]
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
  // Joining areas can create an id none of the individual extensions touched.
  // Keep its original places, then compare the completed decision with the rest.
  const joined = new Map<Member, Member[]>()
  function combine(parts: Member[]) {
    const extensions = parts.filter((m) => m.c.action === "extend")
    const seed = extensions[0]
    if (
      !seed?.row ||
      extensions.length < 2 ||
      extensions.some((m) => m.row !== seed.row) ||
      extensions.every((m) => m.key === seed.key)
    )
      return parts
    const added = new Map<string, string>()
    const extra = extensions.filter((m) => !m.repeat)
    const first = extra[0]
    if (!first) return parts
    const rest = parts.filter((m) => m.c.action !== "extend")
    if (extra.length === 1) return [first, ...rest]
    for (const m of extra)
      for (const [name, original] of areas(m.c.about)) if (!added.has(name)) added.set(name, original)
    const about = added.get("everywhere") ?? [...added.values()].join(", ")
    const [combined] = judge({ ...first.record, candidate: { ...first.c, about } })
    if (!combined) return parts
    if (combined.decision.outcome.startsWith("held_")) {
      if (rest.length) return parts
      for (const m of extra) {
        const written = m.change
        const held = written
          ? question(
              "conflict",
              written.text,
              { messageId: m.c.source.messageId, t: written.t, quote: m.place.quote, span: m.place.span },
              base.ops,
              seed.row.id,
            )
          : m.decision
        emit(m, [m], m.c, held)
      }
      return []
    }
    joined.set(combined, extra)
    return [combined, ...rest]
  }
  type Group = { ready: Member[]; originals: Member[] }
  const groups: Group[] = []
  const choose = (readings: Member[][]) =>
    readings.map((r) => r.reduce((x, y) => (careful(x, y) <= 0 ? x : y))).sort(order)
  const known = members.sort(order).filter((m) => {
    if (m.decision.outcome !== "held_unknown_speaker") return true
    emit(m, [m])
    return false
  })
  for (const group of components(known, connected)) {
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
    const ready = combine(
      choose(readings).filter((m) => {
        if (!m.repeat || m.decision.ops.length) return true
        emit(m, [m])
        return false
      }),
    )
    if (ready.length) groups.push({ ready, originals: group })
  }
  const connectsAfterJoin = (a: Group, b: Group) =>
    a.ready.some((x) => b.ready.some((y) => (joined.has(x) || joined.has(y)) && connected(x, y)))
  for (const connectedGroups of components(groups, connectsAfterJoin)) {
    const ready = connectedGroups.flatMap((g) => g.ready).sort(order)
    // A newly shared id can connect readings of the same words. Compare every original span.
    const group =
      connectedGroups.length === 1
        ? ready
        : choose(
            components(ready, (a, b) =>
              (joined.get(a) ?? [a]).some((x) => (joined.get(b) ?? [b]).some((y) => overlap(x, y))),
            ),
          )
    // The result must also replace every old rule the statements would replace.
    // Covering its areas while leaving a different instruction in force isn't enough.
    const ends = group.filter(
      ({ change, normalized }) =>
        change &&
        normalized &&
        group.every((other) => other.change && other.normalized && satisfies(normalized, other.normalized)),
    )
    const winner = ends.find(({ row, repeat }) => group.every((m) => !m.row || m.repeat || (!repeat && m.row === row)))
    const first = winner ?? group[0]
    if (!first) continue
    const parts = group.flatMap((m) => joined.get(m) ?? [m]).sort(order)
    if (winner) {
      // A narrower statement cannot justify the additional areas. If the wider rule
      // is declined, the writer still needs each independently confirmed narrower rule.
      if (base.confirming && needsAgreementCheck(winner.decision))
        for (const m of group) if (!ends.includes(m)) emit(m, [m], m.c, { ...m.decision, id: undefined, ops: [] })
      emit(winner, ends.flatMap((m) => joined.get(m) ?? [m]).sort(order))
      continue
    }
    if (group.every((m) => !m.change && m.key === first.key)) {
      emit(first, parts)
      continue
    }
    const { date, source } = first.c
    const originals = connectedGroups.flatMap((g) => g.originals).sort(order)
    const rules = originals.flatMap((m) =>
      m.row ? [agreementDisplayText(m.row)] : m.fields ? [plainText(m.fields.text)] : [],
    )
    result.push({
      candidate: first.c,
      records: originals.map((m) => m.record),
      quotes: [],
      decision: { outcome: "repeated", ops: [] },
      event: {
        kind: "contradiction",
        speaker: originals.some((m) => m.from !== first.from)
          ? "unknown"
          : first.from === undefined
            ? "person"
            : `person:${speakerId(first.from)}`,
        date,
        sessionId: source.sessionId,
        existing: originals.some((m) => m.row && view.rows.includes(m.row)),
        rules: citations(rules),
        quotes: citations(parts.map((m) => plainText(m.place.quote))),
      },
    })
  }
  // Split questions and completed groups go back into the order of their supporting places.
  const position = new Map(members.map((member, i) => [member.record, i]))
  const start = (plan: Plan) =>
    plan.records.reduce((i, r) => Math.min(i, position.get(r) ?? members.length), members.length)
  result.sort((a, b) => start(a) - start(b))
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
