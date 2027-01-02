import { locate } from "./proposal"
import type { AgreementCandidate } from "./admission"
import { meaning, sameItems, sameLimits } from "./meaning"
import type { AgreementSpeaker, Op } from "./ops"
import type { Row } from "./project"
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
