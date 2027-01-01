import { coversArea, replacementArea } from "./admission-area"
import { decideMessage, type AgreementAct, type Decision } from "./decide"
import {
  conflictHeld,
  onlyReachChanged,
  locateQuote,
  fieldsOf,
  plain,
  repeated,
  reportedRule,
  ruleFields,
  sameSpeaker,
} from "./admission-match"
import { messageKey, messageRuleId, type AgreementSpeaker, type HoldReason, type Op } from "./ops"
import { project, type Projection, type Row } from "./project"
import { encode, ended, speakerId, speakerName, type RowFields } from "./row-fields"
import type { AgreementScope, AgreementSourceEvent, AgreementsPolicy } from "./types"

export { agreementQuote } from "./admission-match"

/** What the parent knows about a message from its own journal. Nothing here may come from a model. */
export interface AdmissionEvidence {
  readonly origin: "person" | "agent" | "unknown"
  readonly sender?: { readonly id: string; readonly label?: string }
  readonly sentAt?: string
  readonly text?: string
}

export interface AgreementCandidate {
  readonly action: "new" | "extend" | "restate" | "broken" | "propose-retire"
  readonly date: string
  readonly source: AgreementSourceEvent
  readonly id?: string
  readonly applies?: AgreementScope
  /** A piece of the cited message, word for word. */
  readonly quote: string
  readonly text?: string
  readonly about?: string
  readonly aboutMessageId?: string
  readonly except?: readonly string[]
  /** "standing", "task" or the end of the rule. */
  readonly until?: string
  readonly replaces?: string
  readonly conflictsWith?: string
  readonly reason?: string
}

export interface AdmissionContext {
  readonly ops: readonly Op[]
  readonly picture?: string
  readonly policy: AgreementsPolicy
  readonly now?: number
  /** The independent check found no subject in the conversation. */
  readonly missingMatter?: boolean
  evidence(sessionId: string, messageId: string): AdmissionEvidence | undefined
}

export type AdmissionOutcome =
  | "admitted"
  | "restated"
  | "broken"
  | "superseded"
  | "proposed"
  | "repeated"
  | "unknown_rule"
  | "unclear_action"
  | "held_not_person"
  | "held_other_speaker"
  | "held_task_only"
  | "held_not_said"
  | "held_outdated"
  | "held_ledger_full"
  | `held_${HoldReason}`

export interface AdmissionResult {
  readonly outcome: AdmissionOutcome
  readonly ops: readonly Op[]
  readonly id?: string
}

/** The only way from something somebody said to a rule. The first matching check decides. */
export function admitAgreement(candidate: AgreementCandidate, context: AdmissionContext): AdmissionResult {
  const { ops, policy, picture, now = Date.now() } = context
  const { sessionId, messageId } = candidate.source
  const said = context.evidence(sessionId, messageId)
  if (said?.origin === "agent") return none("held_not_person")
  const located = locateQuote(candidate.quote, said?.text)
  if (!said || !located) return none("held_not_said")
  const { quote, message, span } = located

  const from = said.sender && speakerName(said.sender)
  let supplied = candidate.action === "new" ? ruleFields(candidate, from) : undefined
  if (candidate.action === "restate") {
    const { action, id, source, date } = candidate
    candidate = { action, id, source, date, quote }
  }
  const t = Date.parse(said.sentAt ?? "")
  const ask = (why: HoldReason, text = supplied && encode(supplied), target?: string): AdmissionResult =>
    text === undefined ? none(`held_${why}`) : question(why, text, messageId, Number.isFinite(t) ? t : now, ops, target)
  if (said.origin !== "person" || !Number.isFinite(t)) return ask("unknown_speaker")

  const speaker: AgreementSpeaker = from === undefined ? "person" : `person:${speakerId(from)}`
  const options = { threshold: policy.needsHumanThreshold, limit: policy.maxItems, now }
  const decide = (act: AgreementAct, before: readonly Op[] = ops) =>
    decideMessage(before, { source: candidate.source, sentAt: t, speaker, quote, span, ...act }, options, picture)
  const view = project(ops, options)
  const active = [...view.rows, ...view.evicted]
  const all = [...active, ...view.retired]
  const named = (id: string | undefined, rows: readonly Row[] = active) =>
    rows.find((row) => id !== undefined && row.ids.includes(id))

  if (candidate.action === "broken" || candidate.action === "propose-retire") {
    const rule = named(candidate.id)
    if (!rule) return none("unknown_rule")
    if (!sameSpeaker(rule, from)) return none("held_other_speaker")
    if (candidate.action === "broken") return landed("broken", decide({ op: "breach", id: rule.id }), rule.id)
    const reason = candidate.reason?.trim()
    return reason ? landed("proposed", decide({ op: "propose", id: rule.id, reason }), rule.id) : none("held_not_said")
  }

  if (candidate.action === "extend") {
    const rule = named(candidate.id, view.rows)
    if (!rule || ended(rule, now)) return none("unknown_rule")
    if (!sameSpeaker(rule, from)) return none("held_other_speaker")
    const about = candidate.about?.trim()
    if (!about) return none("held_no_target")
    const before = fieldsOf(rule)
    if (coversArea(before, about))
      return landed("restated", decide({ op: "instruction", text: rule.text, scope: rule.scope }), rule.id)
    supplied = { ...before, about }
    if (conflictHeld(ops, view, t, supplied, rule)) return none("held_conflict")
    // Reuse replacement checks with the ledger's words, including the original speaker label.
    const { date, source } = candidate
    candidate = { action: "new", date, source, quote, replaces: rule.id, applies: rule.scope }
  }

  if (context.missingMatter && supplied) {
    const { about: _area, ...withoutSubject } = supplied
    return ask("no_target", encode(withoutSubject))
  }

  // "new" together with the id of a rule can mean three things. The model has to say which.
  if (candidate.action === "new" && candidate.replaces === undefined && named(candidate.id, all))
    return none("unclear_action")

  const previous = named(candidate.replaces, all)
  const old = named(candidate.replaces)
  const fields = previous && supplied ? replacementArea(previous, supplied, quote) : supplied
  if (fields === "overflow") return ask("conflict", undefined, previous?.id)
  const unlimited = fields !== supplied && !fields?.about
  if (candidate.action === "new" && fields && (!old || sameSpeaker(old, from))) {
    const id = reportedRule(ops, messageKey(messageId, t), fields, speaker, quote, message)
    if (id) return { ...none("repeated"), id }
  }
  const same = repeated(candidate, all, from, fields)
  if (same && (!old || same === old)) {
    const { id, text } = same
    // Both would apply again, the old rule and the one that replaced it.
    if (replaced(same, ops, view)) return ask("conflict", text)
    const scope = old ? (candidate.applies ?? same.scope) : same.scope
    if ((scope !== same.scope || !view.rows.includes(same)) && conflictHeld(ops, view, t, fieldsOf(same), same))
      return none("held_conflict")
    if (scope !== same.scope && same.by === "human") return ask("conflict", text, same.id)
    if (scope !== same.scope && t <= lastWord(same, ops)) return none("held_outdated")
    return landed(scope === same.scope ? "restated" : "superseded", decide({ op: "instruction", text, scope }), id)
  }
  if (!fields) return none("unknown_rule")
  if (candidate.until === "task" || ended(fields, now)) return none("held_task_only")
  const { aboutMessageId } = candidate
  if ((!fields.about && !unlimited) || (aboutMessageId !== undefined && !context.evidence(sessionId, aboutMessageId)))
    return ask("no_target")

  const conflict = named(candidate.conflictsWith)
  if (conflictHeld(ops, view, t, fields, old ?? conflict)) return none("held_conflict")
  if (!old && conflict && onlyReachChanged(conflict, fields)) return none("unclear_action")

  const scope = candidate.applies ?? "project"
  const instruction = { op: "instruction", text: encode(fields), scope } as const
  if (old && replaceable(old, supplied ?? fields, scope, from)) {
    if (t <= lastWord(old, ops)) return none("held_outdated")
    const retired = old.ids.map(
      (id) => ({ op: "retire", t, id, by: "agent", text: old.text, scope: old.scope }) as const,
    )
    const decision = decide(instruction, [...ops, ...retired])
    const to = firstId(decision)
    if (decision.outcome === "refuse" || to === undefined) return landed("superseded", decision, to)
    const changes = [...decision.ops, ...retired.map((op) => ({ ...op, to }))]
    // An older message can't bring back a rule that was retired after it. Then nothing would be left.
    if (project([...ops, ...changes], options).rules.get(to)?.state !== "live") return none("held_outdated")
    return landed("superseded", { ...decision, ops: changes }, to)
  }
  const { replaces, conflictsWith } = candidate
  if (replaces !== undefined || conflictsWith !== undefined || active.some((row) => clashes(row, fields)))
    return ask("conflict", instruction.text, conflict?.id ?? old?.id)
  return landed("admitted", decide(instruction))
}

/** The id a new rule gets. A writer that finds the rule already there can map later proposals that name this id. */
export function proposedId(candidate: AgreementCandidate, evidence: AdmissionContext["evidence"]): string | undefined {
  const said = evidence(candidate.source.sessionId, candidate.source.messageId)
  const fields = ruleFields(candidate, said?.sender && speakerName(said.sender))
  const t = Date.parse(said?.sentAt ?? "")
  if (!fields || !Number.isFinite(t)) return
  return messageRuleId(encode(fields), messageKey(candidate.source.messageId, t))
}

function none(outcome: AdmissionOutcome): AdmissionResult {
  return { outcome, ops: [] }
}

function firstId({ ops: [first] }: Decision): string | undefined {
  return first && "id" in first ? first.id : undefined
}

function landed(outcome: AdmissionOutcome, decision: Decision, id = firstId(decision)): AdmissionResult {
  const { ops } = decision
  if (decision.outcome === "refuse") return { outcome: "held_ledger_full", ops, ...(id && { id }) }
  if (!ops.length) return { ...none("repeated"), ...(id && { id }) }
  return { outcome, ops, ...(id && { id }) }
}

function question(
  why: HoldReason,
  text: string,
  messageId: string,
  t: number,
  ops: readonly Op[],
  target?: string,
): AdmissionResult {
  const key = messageKey(messageId, t)
  // Without a recorded time the key differs on every attempt, so the message itself decides.
  const asked = ops.find((op) => op.op === "refuse" && op.why === why && JSON.parse(op.key)[0] === messageId)
  if (asked?.op === "refuse") return { ...none(`held_${why}`), id: asked.id }
  const id = messageRuleId(text, key)
  return { outcome: `held_${why}`, id, ops: [{ op: "refuse", t, key, id, text, why, ...(target && { target }) }] }
}

function replaceable(old: Row, next: RowFields, scope: AgreementScope, from: string | undefined): boolean {
  if (old.by === "human" || !sameSpeaker(old, from)) return false
  const before = fieldsOf(old)
  // A model that forgets an exception or an end would widen what the person allowed.
  const except = new Set(next.except?.map(plain))
  if ((before.until && !next.until) || before.except?.some((part) => !except.has(plain(part)))) return false
  if (plain(before.text) === plain(next.text)) return true
  return old.scope === scope && !!before.about && plain(before.about) === plain(next.about)
}

function replaced(row: Row, ops: readonly Op[], view: Projection): boolean {
  if (!view.retired.includes(row)) return false
  return ops.some(
    (op) => op.op === "retire" && !!op.to && row.ids.includes(op.id) && view.rules.get(op.to)?.state === "live",
  )
}

/** A message that arrives late must not undo what the person has said since. */
function lastWord(row: Row, ops: readonly Op[]): number {
  let last = -Infinity
  for (const op of ops)
    if ((op.op === "add" || op.op === "new" || op.op === "again" || op.op === "restore") && row.ids.includes(op.id))
      last = Math.max(last, op.t)
  return last
}

/** The same words about the same thing with another end or exception: only the person knows which one holds. */
function clashes(row: Row, next: RowFields): boolean {
  const { text, about } = fieldsOf(row)
  return sameSpeaker(row, next.from) && plain(text) === plain(next.text) && plain(about) === plain(next.about)
}
