import type { AgreementCandidate } from "./admission"
import { normalizeAgreementText } from "./format"
import { messageRuleId, type AgreementSpeaker, type Op } from "./ops"
import type { AgreementScope } from "./types"
import type { Row, Projection } from "./project"
import { canonicalInput, decode, encode, speakerId, type RowFields } from "./row-fields"
import { redactSecretLikeMaterial } from "../sync/redact"

const squash = (text: string) => text.normalize("NFKC").replace(/\s+/gu, " ").trim()

/** Code can't judge what a sentence means. It can prove that the person wrote it. */
export function agreementQuote(quote: string | undefined, text: string | undefined): string | undefined {
  const words = squash(quote ?? "")
  return /[\p{L}\p{N}]/u.test(words) && squash(text ?? "").includes(words) ? words : undefined
}

function maskedWords(text: string): string {
  const masked = redactSecretLikeMaterial(text)
  const normalized = squash(masked)
  return normalized === masked ? masked : redactSecretLikeMaterial(normalized)
}

export function locateQuote(value: string, text: string | undefined) {
  if (!text || !agreementQuote(value, text)) return
  // The extractor receives an already masked transcript. Locate both reporters in that same text.
  const message = maskedWords(text)
  const quote = maskedWords(value)
  const start = message.indexOf(quote)
  if (start >= 0) return { quote, message, span: [start, start + quote.length] as const }
}

export function ruleFields(candidate: AgreementCandidate, from: string | undefined): RowFields | undefined {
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
export const fieldsOf = (row: Shown): RowFields => (row.literal ? { text: row.text } : decode(row.text))
// "C#" and "C" are different subjects, so only the punctuation at the end goes.
export const plain = (text = "") =>
  squash(text)
    .toLowerCase()
    .replace(/[.!?\u3002\uff01\uff1f\s]+$/u, "")

export function sameSpeaker(row: Shown, from: string | undefined): boolean {
  const other = fieldsOf(row).from
  return (other && speakerId(other)) === (from && speakerId(from))
}

export function repeated(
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

/** A fork can report the same instruction using different words. A message can also contain several instructions. */
export function reportedRule(
  ops: readonly Op[],
  key: string,
  fields: RowFields,
  speaker: AgreementSpeaker,
  quote: string,
  message: string,
): string | undefined {
  const id = messageRuleId(encode(fields), key)
  const subject = plain(fields.about)
  const matching = new Set<string>()
  for (const op of ops) {
    if ((op.op !== "new" && op.op !== "again") || op.key !== key) continue
    if (op.id === id) return id
    if (subject && plain(decode(op.text).about) === subject) matching.add(op.id)
  }
  if (!matching.size) return
  let prior: string | undefined
  for (const op of ops) {
    if (op.op !== "source" || op.key !== key || op.speaker !== speaker || !op.quote || !matching.has(op.id)) continue
    const saved = op.span ? message.slice(...op.span) : op.quote
    if (!saved.startsWith(op.quote) || (!quote.includes(saved) && !saved.includes(quote))) continue
    if (prior === undefined || op.id < prior) prior = op.id
  }
  return prior
}

export function replaceable(old: Row, next: RowFields, scope: AgreementScope, from: string | undefined): boolean {
  if (old.by === "human" || !sameSpeaker(old, from)) return false
  const before = fieldsOf(old)
  // A model that forgets an exception or an end would widen what the person allowed.
  const except = new Set(next.except?.map(plain))
  if ((before.until && !next.until) || before.except?.some((part) => !except.has(plain(part)))) return false
  if (plain(before.text) === plain(next.text)) return true
  return old.scope === scope && !!before.about && plain(before.about) === plain(next.about)
}

export function liveReplacement(row: Row, ops: readonly Op[], view: Projection): string | undefined {
  if (!view.retired.includes(row)) return
  const successors = new Map<string, Set<string>>()
  for (const op of ops) {
    if (op.op !== "retire" || !op.to) continue
    const targets = successors.get(op.id) ?? new Set<string>()
    targets.add(op.to)
    successors.set(op.id, targets)
  }
  const pending = new Set(row.ids)
  const live: string[] = []
  for (const id of pending) {
    for (const next of successors.get(id) ?? []) {
      const state = view.rules.get(next)?.state
      if (state === "live") live.push(next)
      if (state === "retired") pending.add(next)
    }
  }
  return live.sort()[0]
}

/** A message that arrives late must not undo what the person has said since. */
export function lastWord(row: Row, ops: readonly Op[]): number {
  let last = -Infinity
  for (const op of ops)
    if ((op.op === "add" || op.op === "new" || op.op === "again" || op.op === "restore") && row.ids.includes(op.id))
      last = Math.max(last, op.t)
  return last
}

/** The same words about the same thing with another end or exception: only the person knows which one holds. */
export function clashes(row: Row, next: RowFields): boolean {
  const { text, about } = fieldsOf(row)
  return sameSpeaker(row, next.from) && plain(text) === plain(next.text) && plain(about) === plain(next.about)
}

export function priorConflict(
  ops: readonly Op[],
  key: string,
  from: string | undefined,
  fields: RowFields | undefined,
  quote: string,
  target?: string,
) {
  for (const op of ops) {
    if (op.op !== "refuse" || op.why !== "conflict" || op.key !== key || !sameSpeaker(op, from)) continue
    if (target && op.target === target) return op.id
    if (op.quote && !quote.includes(op.quote) && !op.quote.includes(quote)) continue
    const old = decode(op.text)
    if (fields && (old.about ? plain(old.about) === plain(fields.about) : plain(old.text) === plain(fields.text)))
      return op.id
  }
}
