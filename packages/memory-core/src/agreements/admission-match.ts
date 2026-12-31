import type { AgreementCandidate } from "./admission"
import { normalizeAgreementText } from "./format"
import { messageRuleId, type AgreementSpeaker, type Op } from "./ops"
import type { Row } from "./project"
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
