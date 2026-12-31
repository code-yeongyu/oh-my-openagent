import { decideMessage, type AgreementAct, type Decision } from "./decide"
import { normalizeAgreementText } from "./format"
import { messageKey, messageRuleId, type AgreementSpeaker, type HoldReason, type Op } from "./ops"
import { project, type Projection, type Row } from "./project"
import { canonicalInput, decode, encode, ended, speakerId, speakerName, type RowFields } from "./row-fields"
import type { AgreementScope, AgreementSourceEvent, AgreementsPolicy } from "./types"

/** What the parent knows about a message from its own journal. Nothing here may come from a model. */
export interface AdmissionEvidence {
  readonly origin: "person" | "agent" | "unknown"
  readonly sender?: { readonly id: string; readonly label?: string }
  readonly sentAt?: string
  readonly text?: string
}

export interface AgreementCandidate {
  readonly action: "new" | "restate" | "broken" | "propose-retire"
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
  /** Distinct proposals in one extraction are decided together. Only earlier saves can be replays. */
  readonly committedCount?: number
  readonly picture?: string
  readonly policy: AgreementsPolicy
  readonly now?: number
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
  const quote = agreementQuote(candidate.quote, said?.text)
  if (!said || quote === undefined) return none("held_not_said")

  const from = said.sender && speakerName(said.sender)
  const fields = ruleFields(candidate, from)
  const t = Date.parse(said.sentAt ?? "")
  const ask = (why: HoldReason, text = fields && encode(fields)): AdmissionResult =>
    text === undefined ? none(`held_${why}`) : question(why, text, messageId, Number.isFinite(t) ? t : now, ops)
  if (said.origin !== "person" || !Number.isFinite(t)) return ask("unknown_speaker")

  const speaker: AgreementSpeaker = from === undefined ? "person" : `person:${speakerId(from)}`
  const options = { threshold: policy.needsHumanThreshold, limit: policy.maxItems, now }
  const decide = (act: AgreementAct, before: readonly Op[] = ops) =>
    decideMessage(before, { source: candidate.source, sentAt: t, speaker, quote, ...act }, options, picture)
  const view = project(ops, options)
  const active = [...view.rows, ...view.evicted]
  const all = [...active, ...view.retired]
  const named = (id: string | undefined, rows = active) => rows.find((row) => id !== undefined && row.ids.includes(id))

  if (candidate.action === "broken" || candidate.action === "propose-retire") {
    const rule = named(candidate.id)
    if (!rule) return none("unknown_rule")
    if (!sameSpeaker(rule, from)) return none("held_other_speaker")
    if (candidate.action === "broken") return landed("broken", decide({ op: "breach", id: rule.id }), rule.id)
    const reason = candidate.reason?.trim()
    return reason ? landed("proposed", decide({ op: "propose", id: rule.id, reason }), rule.id) : none("held_not_said")
  }

  // "new" together with the id of a rule can mean three things. The model has to say which.
  if (candidate.action === "new" && candidate.replaces === undefined && named(candidate.id, all))
    return none("unclear_action")

  const old = named(candidate.replaces)
  // Both the memory tool and the extractor may paraphrase one instruction, also in a fork.
  if (candidate.action === "new" && (!old || sameSpeaker(old, from))) {
    const key = messageKey(messageId, t)
    const prior = ops.find(
      (op, index) =>
        index < (context.committedCount ?? ops.length) && (op.op === "new" || op.op === "again") && op.key === key,
    )
    if (prior && "id" in prior) return { ...none("repeated"), id: prior.id }
  }
  const same = repeated(candidate, all, from, fields)
  if (same && (!old || same === old)) {
    const { id, text } = same
    // Both would apply again, the old rule and the one that replaced it.
    if (replaced(same, ops, view)) return ask("conflict", text)
    const scope = old ? (candidate.applies ?? same.scope) : same.scope
    if (scope !== same.scope && same.by === "human") return ask("conflict")
    if (scope !== same.scope && t <= lastWord(same, ops)) return none("held_outdated")
    return landed(scope === same.scope ? "restated" : "superseded", decide({ op: "instruction", text, scope }), id)
  }
  if (!fields) return none("unknown_rule")
  if (candidate.until === "task" || ended(fields, now)) return none("held_task_only")
  const { aboutMessageId } = candidate
  if (!fields.about || (aboutMessageId !== undefined && !context.evidence(sessionId, aboutMessageId)))
    return ask("no_target")

  const scope = candidate.applies ?? "project"
  const instruction = { op: "instruction", text: encode(fields), scope } as const
  if (old && replaceable(old, fields, scope, from)) {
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
    return ask("conflict")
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

function question(why: HoldReason, text: string, messageId: string, t: number, ops: readonly Op[]): AdmissionResult {
  const key = messageKey(messageId, t)
  // Without a recorded time the key differs on every attempt, so the message itself decides.
  const asked = ops.find((op) => op.op === "refuse" && op.text === text && JSON.parse(op.key)[0] === messageId)
  if (asked?.op === "refuse") return { ...none(`held_${why}`), id: asked.id }
  const id = messageRuleId(text, key)
  return { outcome: `held_${why}`, id, ops: [{ op: "refuse", t, key, id, text, why }] }
}

const squash = (text: string) => text.normalize("NFKC").replace(/\s+/gu, " ").trim()

/** Code can't judge what a sentence means. It can prove that the person wrote it. */
export function agreementQuote(quote: string | undefined, text: string | undefined): string | undefined {
  const words = squash(quote ?? "")
  return /[\p{L}\p{N}]/u.test(words) && squash(text ?? "").includes(words) ? words : undefined
}

function ruleFields(candidate: AgreementCandidate, from: string | undefined): RowFields | undefined {
  if (candidate.text === undefined) return
  const given = decode(canonicalInput(candidate.text))
  const about = candidate.about?.trim() || given.about
  const except = candidate.except?.length ? candidate.except : given.except
  const until =
    candidate.until === "task" || candidate.until === "standing" ? undefined : (candidate.until ?? given.until)
  return {
    text: given.text,
    ...(from !== undefined && { from }),
    ...(about && { about }),
    ...(except && { except }),
    ...(until && { until }),
  }
}

type Shown = Pick<Row, "text" | "literal">
const fieldsOf = (row: Shown): RowFields => (row.literal ? { text: row.text } : decode(row.text))
// "C#" and "C" are different subjects, so only the punctuation at the end goes.
const plain = (text = "") =>
  squash(text)
    .toLowerCase()
    .replace(/[.!?\u3002\uff01\uff1f\s]+$/u, "")

function sameSpeaker(row: Shown, from: string | undefined): boolean {
  const other = fieldsOf(row).from
  return (other && speakerId(other)) === (from && speakerId(from))
}

function repeated(
  { action, id, replaces }: AgreementCandidate,
  rows: readonly Row[],
  from: string | undefined,
  fields: RowFields | undefined,
): Row | undefined {
  const own = rows.filter((row) => sameSpeaker(row, from))
  // Naming a rule to repeat and another to replace contradicts itself. The one to replace counts.
  const named =
    action === "restate" && replaces === undefined
      ? own.find((row) => id !== undefined && row.ids.includes(id))
      : undefined
  if (named || !fields) return named
  const wanted = normalizeAgreementText(encode(fields))
  const same = own.find((row) => normalizeAgreementText(row.text, row.literal) === wanted)
  if (same || replaces !== undefined) return same
  // Older rules have no subject. The same words still mean the same rule.
  return own.find((row) => {
    const { about, except, until, text } = fieldsOf(row)
    return !about && !except && !until && plain(text) === plain(fields.text)
  })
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
