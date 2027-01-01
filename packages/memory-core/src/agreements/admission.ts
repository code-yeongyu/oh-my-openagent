import { isDeepStrictEqual } from "node:util"
import { clashes, repeated, replacementArea } from "./admission-area"
import { cause, effectiveLog } from "./effective-log"
import { question, answerQuestion } from "./questions"
import { decideMessage, type AgreementAct, type Decision } from "./decide"
import {
  fieldsOf,
  onlyReachChanged,
  locateQuote,
  replaceable,
  liveReplacement,
  lastWord,
  reportedRule,
  ruleFields,
  sameSpeaker,
} from "./admission-match"
import { messageKey, messageRuleId, type AgreementSpeaker, type HoldReason, type Op } from "./ops"
import { project, type Row } from "./project"
import { encode, ended, speakerId, speakerName } from "./row-fields"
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
  readonly question?: string
  readonly decline?: boolean
  readonly action: "change" | "new" | "extend" | "restate" | "broken" | "propose-retire"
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
  /** Only the extractor requires a separate answer. Null keeps the existing scope. */
  readonly approvedScope?: AgreementScope | null
  evidence(sessionId: string, messageId: string): AdmissionEvidence | undefined
}

export type AdmissionOutcome =
  | "declined"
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
  /** The proposed change still needs confirmation before asking about a collision in scope. */
  readonly checkReplacement?: boolean
  readonly scopeChange?: AgreementScope
  readonly ops: readonly Op[]
  readonly id?: string
}

/** The only way from something somebody said to a rule. The first matching check decides. */
export function admitAgreement(candidate: AgreementCandidate, context: AdmissionContext): AdmissionResult {
  const { policy, now = Date.now() } = context
  const log = effectiveLog(context.ops)
  const { ops, held } = log
  const { sessionId, messageId } = candidate.source
  const said = context.evidence(sessionId, messageId)
  if (said?.origin === "agent") return none("held_not_person")
  const located = locateQuote(candidate.quote, said?.text)
  if (!said || !located) return none("held_not_said")
  const { quote, message, span } = located

  const from = said.sender && speakerName(said.sender)
  let supplied = candidate.action === "new" ? ruleFields(candidate, from) : undefined
  if (candidate.action === "restate") {
    const { action, id, source, date, question, decline } = candidate
    candidate = { action, id, source, date, question, decline, quote }
  }
  const t = Date.parse(said.sentAt ?? "")
  const evidence = { messageId, t: Number.isFinite(t) ? t : now, undated: !Number.isFinite(t), quote, span }
  const ask = (
    why: HoldReason,
    text = supplied && encode(supplied),
    target = candidate.replaces ?? candidate.conflictsWith,
  ): AdmissionResult => (text === undefined ? none(`held_${why}`) : question(why, text, evidence, ops, target))
  const answering = candidate.question !== undefined || candidate.decline
  if (said.origin !== "person" || !Number.isFinite(t)) return answering ? none("held_not_said") : ask("unknown_speaker")

  const options = { threshold: policy.needsHumanThreshold, limit: policy.maxItems, now }
  const view = project(log, options)
  const submitted = candidate
  const { action, replaces, id, conflictsWith } = candidate
  const result = answering ? answerQuestion(candidate, view, ops, now, from, t, quote, admit) : admit()
  if (!result.ops.length || result.ops.every((op) => op.op === "refuse")) return result
  const scopeChange = checkExit(submitted, context, result, from, view)
  if (scopeChange === false) return conflict()
  // A completed replacement may land on a second, already existing rule.
  if (result.ops.some((op) => op.op === "retire")) {
    const renewal = result.ops.find((op): op is Op & { op: "again" } => op.op === "again")
    if (
      renewal &&
      !repeated(
        { ...candidate, replaces: renewal.id },
        [...view.rows, ...view.evicted, ...view.retired],
        from,
        supplied,
      )?.whole
    )
      return { ...none("repeated"), id: renewal.id }
  }
  if (!scopeChange) return result
  if (context.approvedScope !== undefined && context.approvedScope !== scopeChange) {
    const before = view.rows.find((r) => replaces && r.ids.includes(replaces))
    if (!before || before.scope === candidate.applies) return conflict()
    return admitAgreement({ ...candidate, applies: before.scope }, context)
  }
  return { ...result, scopeChange }

  function conflict(): AdmissionResult {
    const target = replaces ?? conflictsWith ?? id
    const write = result.ops.find((op) => op.op === "new" || op.op === "again")
    const text = write && "text" in write ? write.text : target && view.rules.get(target)?.text
    const held = ask("conflict", action === "new" ? undefined : text, target)
    return result.ops.some((op) => op.op === "retire") ? { ...held, checkReplacement: true } : held
  }

  function admit(): AdmissionResult {
    const { picture } = context
    const speaker: AgreementSpeaker = from === undefined ? "person" : `person:${speakerId(from)}`

    const decide = (act: AgreementAct, before: readonly Op[] = context.ops) =>
      decideMessage(before, { source: candidate.source, sentAt: t, speaker, quote, span, ...act }, options, picture)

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
      return reason
        ? landed("proposed", decide({ op: "propose", id: rule.id, reason }), rule.id)
        : none("held_not_said")
    }

    const extending = candidate.action === "extend"
    if (extending) {
      const rule = named(candidate.id, view.rows)
      if (!rule || ended(rule, now)) return none("unknown_rule")
      if (!sameSpeaker(rule, from)) return none("held_other_speaker")
      const about = candidate.about?.trim()
      if (!about) return none("held_no_target")
      const before = fieldsOf(rule)
      if (before.about && Array.from(about).length > 120) {
        const summary = Array.from(about).slice(0, 119).join("") + "…"
        return ask("conflict", encode({ ...before, about: summary }), rule.id)
      }
      supplied = { ...before, about }
      const { date, source } = candidate
      candidate = { action: "new", date, source, quote, replaces: rule.id, applies: rule.scope }
    }

    // "new" together with the id of a rule can mean three things. The model has to say which.
    if (candidate.action === "new" && candidate.replaces === undefined && named(candidate.id, all))
      return none("unclear_action")

    const previous = named(candidate.replaces, all)
    const old = named(candidate.replaces)
    const match =
      repeated(candidate, view.rows, from, supplied, old) ??
      repeated(candidate, [...view.evicted, ...view.retired], from, supplied, old)
    const fields = match
      ? fieldsOf(match.row)
      : previous && supplied
        ? replacementArea(previous, supplied, quote, extending)
        : supplied
    if (fields === "overflow") return ask("conflict", undefined, previous?.id)
    const unlimited = fields !== supplied && !fields?.about
    const literal = match?.row.literal ? match.row.text : undefined
    const words = literal ?? (fields ? encode(fields) : named(candidate.id, all)?.text)
    const key = messageKey(messageId, t)
    let stop = words && held({ key, t, text: words, span, id: candidate.id })
    // Check an extension's starting rule too. An untargeted retry can refine this message's subject.
    if (!stop && fields) {
      const original = extending
        ? previous?.text
        : !candidate.replaces && !candidate.conflictsWith && fields.about && encode({ text: fields.text, from })
      const retry = original && held({ key, t, text: original, span })
      if (retry && retry.key === key) stop = retry
    }
    if (stop) {
      if (candidate.until === "task" || (fields && ended(fields, now))) return none("held_task_only")
      return stop.until > stop.t ? none("held_outdated") : { ...none("held_conflict"), id: stop.id }
    }
    // An earlier message cannot settle a later conflict over the rule it would retire.
    if (
      old &&
      view.refused.some(
        (op) => op.why === "conflict" && op.t > t && op.target && old.ids.includes(op.target) && sameSpeaker(op, from),
      )
    )
      return none("held_conflict")
    if (context.missingMatter && supplied) {
      const { about: _area, ...withoutSubject } = supplied
      return ask("no_target", literal ?? encode(withoutSubject))
    }
    if (candidate.action === "new" && fields && !literal && (!old || sameSpeaker(old, from))) {
      const id = reportedRule(ops, messageKey(messageId, t), fields, speaker, quote, message)
      if (id) return { ...none("repeated"), id }
    }
    if (match) {
      const { row: same } = match
      const { id, text } = same
      if (ended(same, now)) return none("held_task_only")
      const scope = old ? (candidate.applies ?? same.scope) : same.scope
      const decision = decide({ op: "instruction", text, scope })
      // One displayed rule can also match inactive ids on another device.
      const inactive = new Set(
        decision.ops.flatMap((op) => (op.op === "again" && view.rules.get(op.id)?.state !== "live" ? [op.id] : [])),
      )
      // An ordinary reaffirmation could undo a retirement received at the next sync.
      if (candidate.until === "task" || (fields && ended(fields, now)))
        return inactive.size || scope !== same.scope ? none("held_task_only") : { ...none("repeated"), id }
      if (!match.whole) {
        if (scope !== same.scope || (inactive.size && (!fields?.about || scope !== candidate.applies)))
          return ask("conflict", literal ?? (supplied && encode(supplied)), id)
        return { ...none(view.rows.includes(same) ? "restated" : "repeated"), id }
      }
      for (const row of view.retired) {
        if (!row.ids.some((id) => inactive.has(id))) continue
        const successor = liveReplacement(row, ops, view)
        if (successor) return ask("conflict", text, successor)
      }
      if (inactive.size && context.missingMatter) return ask("no_target", text)
      if (scope !== same.scope && same.by === "human") return ask("conflict", text, same.id)
      if (scope !== same.scope && t <= lastWord(same, ops)) return none("held_outdated")
      return landed(scope !== same.scope ? "superseded" : inactive.size ? "admitted" : "restated", decision, id)
    }
    if (!fields) return none("unknown_rule")
    if (candidate.until === "task" || ended(fields, now)) return none("held_task_only")
    const { aboutMessageId } = candidate
    if ((!fields.about && !unlimited) || (aboutMessageId !== undefined && !context.evidence(sessionId, aboutMessageId)))
      return ask("no_target")

    const conflict = named(candidate.conflictsWith)
    if (!old && conflict && onlyReachChanged(conflict, fields)) return none("unclear_action")
    const scope = candidate.applies ?? "project"
    const instruction = { op: "instruction", text: encode(fields), scope } as const
    if (old && replaceable(old, supplied ?? fields, scope, from)) {
      if (t <= lastWord(old, ops)) return none("held_outdated")
      const destination = repeated({ ...candidate, replaces: undefined }, view.retired, from, fields)?.row
      if (destination) {
        const later = ops.some((op) => op.op === "retire" && op.t >= t && destination.ids.includes(op.id))
        if (later) return none("held_outdated")
      }
      const retired = old.ids.map(
        (id) => ({ op: "retire", t, id, by: "agent", text: old.text, scope: old.scope }) as const,
      )
      const decision = decide(instruction, [...context.ops, ...retired])
      const to = firstId(decision)
      if (decision.outcome === "refuse" || to === undefined) return landed("superseded", decision, to)
      const link = cause(to, messageKey(messageId, t))
      const changes = [...decision.ops, ...retired.map((op) => ({ ...op, to, cause: link }))]
      return landed("superseded", { ...decision, ops: changes }, to)
    }
    const { replaces, conflictsWith } = candidate
    const target = replaces ?? conflictsWith ?? active.find((row) => clashes(row, fields))?.id
    if (target !== undefined) return ask("conflict", instruction.text, target)
    return landed("admitted", decide(instruction))
  }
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

// An invalid transition returns false. A change of scope returns the direction requiring approval.
function checkExit(
  candidate: AgreementCandidate,
  context: AdmissionContext,
  result: AdmissionResult,
  from: string | undefined,
  view: ReturnType<typeof project>,
) {
  const { action, replaces, applies } = candidate
  const now = context.now ?? Date.now()
  const options = { threshold: context.policy.needsHumanThreshold }
  const supplied = action === "new" ? ruleFields(candidate, from) : undefined
  const after = project([...context.ops, ...result.ops], options)
  const retired = result.ops.filter((op) => op.op === "retire")
  // Compare the submitted subject before adding back any earlier areas.
  const onlyScope = action === "new" && replaces && result.outcome === "superseded" && !retired.length
  const target = onlyScope ? view.rows.find((r) => r.ids.includes(replaces)) : undefined
  const original = target && repeated(candidate, [target], from, supplied, target)
  const editable = original?.whole ? original.row.ids : []
  let scopeChange: AgreementScope | undefined
  for (const [id, rule] of view.rules) {
    const next = after.rules.get(id)
    if (!sameSpeaker(rule, from) && !isDeepStrictEqual(rule, next)) return false
    if (next && next.scope !== rule.scope) {
      if (!editable.includes(id) || next.scope !== applies) return false
      if (rule.state === "live" && !ended(rule, now)) scopeChange = next.scope
    }
  }
  // A manual copy keeps its own scope on revival, even when the operation names another one.
  for (const op of result.ops) {
    if (op.op !== "again") continue
    const next = after.rules.get(op.id)
    if (next?.state !== "live" || view.rules.get(op.id)?.state === "live") continue
    if (next.scope !== op.scope) return false
    if (action === "restate" && candidate.id && next.scope !== view.rules.get(candidate.id)?.scope) return false
  }
  for (const op of retired) {
    const next = op.to && after.rules.get(op.to)
    const old = view.rules.get(op.id)
    if (!old || !next || next.state !== "live" || ended(next, now)) return false
    if (!sameSpeaker(next, fieldsOf(old).from) || (action === "extend" && old.scope !== next.scope)) return false
    if (old.state === "live" && old.scope !== next.scope && !ended(old, now)) scopeChange = next.scope
  }
  return scopeChange
}
