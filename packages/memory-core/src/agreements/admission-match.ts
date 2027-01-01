import { locate } from "./proposal"
import type { AgreementCandidate } from "./admission"
import { meaning, sameItems, sameLimits } from "./meaning"
import type { AgreementSpeaker, Op } from "./ops"
import type { AgreementScope } from "./types"
import type { Row, Projection } from "./project"
import { canonicalInput, decode, speakerId, type RowFields } from "./row-fields"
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
  const span = locate(message, quote)
  if (span) return { quote, message, span }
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

export function sameSpeaker(row: Shown, from: string | undefined): boolean {
  const other = fieldsOf(row).from
  return (other && speakerId(other)) === (from && speakerId(from))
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
  const subject = meaning(fields)
  const matching = new Set<string>()
  for (const op of ops) {
    if ((op.op !== "new" && op.op !== "again") || op.key !== key) continue
    const prior = meaning(decode(op.text))
    if (subject.from !== prior.from || !sameItems(prior.about, subject.about)) continue
    if (subject.text === prior.text && sameLimits(subject, prior)) return op.id
    if (subject.about.length) matching.add(op.id)
  }
  if (!matching.size) return
  let prior: string | undefined
  for (const op of ops) {
    if (op.op !== "source" || op.event || op.key !== key || op.speaker !== speaker || !op.quote || !matching.has(op.id))
      continue
    const saved = op.span ? message.slice(op.span[0], op.span[1]) : op.quote
    if (!saved.startsWith(op.quote) || (!quote.includes(saved) && !saved.includes(quote))) continue
    if (prior === undefined || op.id < prior) prior = op.id
  }
  return prior
}

/** Changing only the reach of an instruction needs a replacement id, not a conflict question. */
export function onlyReachChanged(row: Row, next: RowFields): boolean {
  const before = meaning(fieldsOf(row))
  const proposed = meaning(next)
  return (
    row.by === "agent" &&
    before.from === proposed.from &&
    before.text === proposed.text &&
    !sameItems(before.about, proposed.about) &&
    sameLimits(before, proposed)
  )
}

export function replaceable(old: Row, next: RowFields, scope: AgreementScope, from: string | undefined): boolean {
  if (old.by === "human" || !sameSpeaker(old, from)) return false
  const before = meaning(fieldsOf(old), old.scope)
  const proposed = meaning(next, scope)
  // A model that forgets an exception or an end would widen what the person allowed.
  if (
    (before.until !== undefined && proposed.until === undefined) ||
    before.except.some((part) => !proposed.except.includes(part))
  )
    return false
  if (before.text === proposed.text) return true
  return before.scope === proposed.scope && !!before.about.length && sameItems(before.about, proposed.about)
}

export function liveReplacement(row: Row, ops: readonly Op[], view: Projection): string | undefined {
  if (!view.retired.includes(row)) return
  const successors = Map.groupBy(
    ops.filter((o) => o.op === "retire"),
    (o) => o.id,
  )
  const pending = new Set(row.ids)
  const live: string[] = []
  for (const id of pending) {
    for (const { to: next } of successors.get(id) ?? []) {
      if (!next) continue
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
