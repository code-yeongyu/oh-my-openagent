import { effectiveLog } from "./effective-log"
import { question } from "./questions"
import { decideMessage, type AgreementAct, type Decision } from "./decide"
import { locateQuote, reportedRule, ruleFields, sameSpeaker } from "./admission-match"
import { messageKey, messageRuleId, type AgreementSpeaker, type HoldReason, type Op } from "./ops"
import { project } from "./project"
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
  evidence(sessionId: string, messageId: string): AdmissionEvidence | undefined
}

export type AdmissionOutcome =
  | "admitted"
  | "broken"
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
  const supplied = candidate.action === "new" ? ruleFields(candidate, from) : undefined
  const t = Date.parse(said.sentAt ?? "")
  const evidence = { messageId, t: Number.isFinite(t) ? t : now, undated: !Number.isFinite(t), quote, span }
  const ask = (why: HoldReason, text = supplied && encode(supplied)): AdmissionResult =>
    text === undefined ? none(`held_${why}`) : question(why, text, evidence, ops, candidate.conflictsWith)
  if (said.origin !== "person" || !Number.isFinite(t)) return ask("unknown_speaker")
  const options = { threshold: policy.needsHumanThreshold, limit: policy.maxItems, now }
  const view = project(log, options)
  const { picture } = context
  const speaker: AgreementSpeaker = from === undefined ? "person" : `person:${speakerId(from)}`

  const decide = (act: AgreementAct) =>
    decideMessage(context.ops, { source: candidate.source, sentAt: t, speaker, quote, span, ...act }, options, picture)

  const active = [...view.rows, ...view.evicted]
  if (candidate.action === "broken" || candidate.action === "propose-retire") {
    const rule = active.find((r) => candidate.id && r.ids.includes(candidate.id))
    if (!rule) return none("unknown_rule")
    if (!sameSpeaker(rule, from)) return none("held_other_speaker")
    if (candidate.action === "broken") return landed("broken", decide({ op: "breach", id: rule.id }), rule.id)
    const reason = candidate.reason?.trim()
    return reason ? landed("proposed", decide({ op: "propose", id: rule.id, reason }), rule.id) : none("held_not_said")
  }

  if (candidate.action !== "new" || candidate.replaces || candidate.id) return none("unclear_action")
  if (!supplied) return none("unknown_rule")
  if (candidate.until === "task" || ended(supplied, now)) return none("held_task_only")
  const key = messageKey(messageId, t)
  const text = encode(supplied)
  let stop = held({ key, t, text, span })
  if (!stop && !candidate.conflictsWith && supplied.about) {
    const retry = held({ key, t, text: encode({ text: supplied.text, from }), span })
    if (retry?.key === key) stop = retry
  }
  if (stop) return stop.until > stop.t ? none("held_outdated") : { ...none("held_conflict"), id: stop.id }
  if (context.missingMatter) return ask("no_target", encode({ ...supplied, about: undefined }))
  const id = reportedRule(ops, key, supplied, speaker, quote, message)
  if (id) return { ...none("repeated"), id }
  if (
    !supplied.about ||
    (candidate.aboutMessageId !== undefined && !context.evidence(sessionId, candidate.aboutMessageId))
  )
    return ask("no_target")
  if (candidate.conflictsWith) return ask("conflict")
  const decision = decide({ op: "instruction", text, scope: candidate.applies ?? "project" })
  if (decision.ops.some((op) => op.op === "evict" && !sameSpeakerForId(op.id))) return ask("conflict")
  if (decision.ops.some((op) => op.op === "again")) return { ...none("repeated"), id: firstId(decision) }
  return landed("admitted", decision)
  function sameSpeakerForId(id: string) {
    const rule = view.rules.get(id)
    return rule && sameSpeaker(rule, from)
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
