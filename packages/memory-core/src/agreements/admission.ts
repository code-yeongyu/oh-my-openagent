import { decideMessage, type AgreementAct, type Decision } from "./decide"
import { normalizeAgreementText } from "./format"
import { messageKey, messageRuleId, type AgreementSpeaker, type HoldReason, type Op, type RuleOp } from "./ops"
import { project, type Rule } from "./project"
import { canonicalInput, decode, encode, speakerId, speakerName, type RowFields } from "./row-fields"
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
  | "held_not_person"
  | "held_other_speaker"
  | "held_task_only"
  | "held_ledger_full"
  | `held_${HoldReason}`

export interface AdmissionResult {
  readonly outcome: AdmissionOutcome
  readonly ops: readonly RuleOp[]
  readonly receipts: readonly string[]
  readonly id?: string
}

/** The only way from something somebody said to a rule. The first matching check decides. */
export function admitAgreement(candidate: AgreementCandidate, context: AdmissionContext): AdmissionResult {
  const { ops, policy, picture, now = Date.now() } = context
  const { sessionId, messageId } = candidate.source
  const said = context.evidence(sessionId, messageId)
  if (said?.origin === "agent") return none("held_not_person")

  const from = said?.sender && speakerName(said.sender)
  const speaker: AgreementSpeaker = from === undefined ? "person" : `person:${speakerId(from)}`
  const sentAt = said?.sentAt ?? `${candidate.date}T00:00:00.000Z`
  const t = Date.parse(sentAt)
  const options = { threshold: policy.needsHumanThreshold, limit: policy.maxItems, now }
  const decide = (act: AgreementAct, before: readonly Op[] = ops) =>
    decideMessage(before, { source: candidate.source, sentAt, speaker, ...act }, options, picture)
  const fields = ruleFields(candidate, from)
  const hold = (why: HoldReason): AdmissionResult => {
    if (!fields) return none(`held_${why}`)
    const text = encode(fields)
    const key = messageKey(messageId, t)
    const id = messageRuleId(text, key)
    const known = ops.some((op) => op.op === "refuse" && op.id === id)
    return { outcome: `held_${why}`, id, receipts: [], ops: known ? [] : [{ op: "refuse", t, key, id, text, why }] }
  }
  if (said?.origin !== "person" || !said.sentAt) return hold("unknown_speaker")

  const view = project(ops, options)
  const named = (id = candidate.id) => {
    const rule = id === undefined ? undefined : view.rules.get(id)
    return rule?.state === "gone" ? undefined : rule
  }
  if (candidate.action === "broken" || candidate.action === "propose-retire") {
    const rule = named()
    if (!rule) return none("unknown_rule")
    if (!sameSpeaker(rule, from)) return none("held_other_speaker")
    return candidate.action === "broken"
      ? landed("broken", decide({ op: "breach", id: rule.id }), rule.id)
      : landed("proposed", decide({ op: "propose", id: rule.id, reason: candidate.reason ?? "" }), rule.id)
  }

  const existing = restated(candidate, candidate.action === "restate" ? named() : undefined, fields, view.rules, from)
  if (existing) {
    const { id, text, scope } = existing
    return landed("restated", decide({ op: "instruction", text, scope }), id)
  }
  if (candidate.until === "task") return none("held_task_only")
  if (!fields) return none("unknown_rule")
  const about = candidate.aboutMessageId === undefined ? said : context.evidence(sessionId, candidate.aboutMessageId)
  if (!fields.about || !about) return hold("no_target")
  if (said.text !== undefined && !grounded(fields.text, said.text + "\n" + (about.text ?? ""))) return hold("not_said")

  const text = encode(fields)
  const scope = candidate.applies ?? "project"
  const instruction = { op: "instruction", text, scope } as const
  const old = named(candidate.replaces)
  if (old && replaceable(old, fields, scope, from)) {
    const retire = { op: "retire", t, id: old.id, by: "agent", text: old.text, scope: old.scope } as const
    const decision = decide(instruction, [...ops, retire])
    const id = decision.ops[0]?.id
    if (decision.outcome !== "new" || id === undefined) return landed("superseded", decision, id)
    return landed(
      "superseded",
      { ...decision, ops: [...decision.ops, ...inherit(old, id, ops), { ...retire, to: id }] },
      id,
    )
  }
  if (candidate.replaces !== undefined || candidate.conflictsWith !== undefined || clashes(fields, view.rules))
    return hold("conflict")
  return landed("admitted", decide(instruction))
}

function none(outcome: AdmissionOutcome): AdmissionResult {
  return { outcome, ops: [], receipts: [] }
}

function landed(outcome: AdmissionOutcome, decision: Decision, id = decision.ops[0]?.id): AdmissionResult {
  const { ops, receipts = [] } = decision
  if (decision.outcome === "refuse") return { outcome: "held_ledger_full", ops, receipts, ...(id && { id }) }
  if (!ops.length) return { ...none("repeated"), ...(id && { id }) }
  return { outcome, ops, receipts, ...(id && { id }) }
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

const fieldsOf = (rule: Rule): RowFields => (rule.literal ? { text: rule.text } : decode(rule.text))
const plain = (text = "") => normalizeAgreementText(text, true)

function sameSpeaker(rule: Rule, from: string | undefined): boolean {
  const other = fieldsOf(rule).from
  return (other && speakerId(other)) === (from && speakerId(from))
}

function restated(
  { replaces }: AgreementCandidate,
  named: Rule | undefined,
  fields: RowFields | undefined,
  rules: ReadonlyMap<string, Rule>,
  from: string | undefined,
): Rule | undefined {
  if (named && sameSpeaker(named, from)) return named
  if (!fields) return
  const wanted = normalizeAgreementText(encode(fields))
  const candidates = [...rules.values()].filter((rule) => rule.state !== "gone" && sameSpeaker(rule, from))
  const same = candidates.find((rule) => normalizeAgreementText(rule.text, rule.literal) === wanted)
  if (same || replaces !== undefined) return same
  // Older rules have no target. The same words still mean the same rule.
  return candidates.find((rule) => {
    const { about, except, until, text } = fieldsOf(rule)
    return !about && !except && !until && plain(text) === plain(fields.text)
  })
}

function replaceable(old: Rule, next: RowFields, scope: AgreementScope, from: string | undefined): boolean {
  if (old.by === "human" || old.state === "retired" || !sameSpeaker(old, from)) return false
  const before = fieldsOf(old)
  return (
    plain(before.text) === plain(next.text) ||
    (old.scope === scope && !!before.about && plain(before.about) === plain(next.about))
  )
}

/** The same words about the same thing with another end or exception: only the person knows which one holds. */
function clashes(next: RowFields, rules: ReadonlyMap<string, Rule>): boolean {
  for (const rule of rules.values()) {
    if (rule.state !== "live" || !sameSpeaker(rule, next.from)) continue
    const { text, about } = fieldsOf(rule)
    if (plain(text) === plain(next.text) && plain(about) === plain(next.about)) return true
  }
  return false
}

/** Open breaches follow the rule that replaces it. Counts from released versions stay with the old one. */
function inherit(old: Rule, id: string, ops: readonly Op[]): RuleOp[] {
  const cleared = new Set(
    ops.flatMap((op) => ((op.op === "ack" || op.op === "drop") && op.id === old.id ? op.keys : [])),
  )
  return ops.flatMap((op) =>
    op.op === "breach" && op.id === old.id && !cleared.has(op.key)
      ? [{ op: "breach", t: op.t, key: op.key, id, base: 0 }]
      : [],
  )
}

const WORD = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}]+/gu
function units(text: string): string[] {
  return Array.from(text.normalize("NFKC").toLowerCase().matchAll(WORD), ([word]) => word).flatMap((word) => {
    if (/^[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(word))
      return word.length < 2 ? [word] : Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))
    return word.length < 3 ? [] : [word.slice(0, 4)]
  })
}

/** A model can cite any message of the person. At least a third of the rule has to stand there. */
function grounded(rule: string, source: string): boolean {
  const wanted = new Set(units(rule))
  const there = new Set(units(source))
  let found = 0
  for (const unit of wanted) if (there.has(unit)) found++
  return found * 3 >= wanted.size
}
