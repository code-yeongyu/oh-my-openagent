import { canonicalInput as cleanAgreementText, decode } from "./row-fields"
import type { FactsPayload } from "../facts/extraction"
import { transcriptOriginOf, transcriptSenderOf } from "../journal/entries"
import { AGREEMENT_TEXT_MAX_CHARS, type AgreementExtractionRecord, type AgreementSourceEvent } from "./types"

export class AgreementRecordValidationError extends Error {
  override readonly name = "AgreementRecordValidationError"
}

/** The optional fields each action has no use for. Models send them along, often empty, and mean nothing by it. */
const UNUSED_FIELDS = new Map<unknown, readonly string[]>([
  ["new", ["id", "reason"]],
  ["reaffirm", ["applies", "reason"]],
  ["propose-retire", ["applies", "text"]],
])

function meaningfulFields(record: Record<string, unknown>): Record<string, unknown> {
  const unused = UNUSED_FIELDS.get(record.action) ?? []
  return Object.fromEntries(Object.entries(record).filter(([key]) => !unused.includes(key)))
}

export function parseAgreementRecord(value: unknown, index: number, released = false): AgreementExtractionRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw invalid(index, "record must be an object")
  const record = meaningfulFields({ ...value })
  const date = validDate(record.date)
  if (date === undefined) throw invalid(index, "date must be YYYY-MM-DD")
  const source = record.source === undefined ? undefined : parseSource(record.source, index)
  const withSource = source === undefined ? {} : { source }
  if (record.action === "new") {
    assertKeys(record, ["action", "applies", "text", "date", "source"], index)
    const text = boundedText(record.text, index, released)
    if (text === undefined) throw invalid(index, "text must be non-empty")
    if (record.applies !== "global" && record.applies !== "project")
      throw invalid(index, "applies must be global or project")
    return { action: "new", applies: record.applies, text, date, ...withSource }
  }
  if (record.action !== "reaffirm" && record.action !== "propose-retire")
    throw invalid(index, "action must be new, reaffirm or propose-retire")
  assertKeys(record, ["action", "id", "date", record.action === "reaffirm" ? "text" : "reason", "source"], index)
  if (typeof record.id !== "string" || !/^[0-9a-f]{10}$/.test(record.id))
    throw invalid(index, "id must name an existing agreement")
  if (record.action === "propose-retire") {
    const reason = boundedText(record.reason, index)
    if (!reason) throw invalid(index, "reason must be non-empty")
    if (Array.from(reason).length > AGREEMENT_TEXT_MAX_CHARS) throw invalid(index, "reason is too long")
    return { action: "propose-retire", id: record.id, reason, date, ...withSource }
  }
  const text = record.text === undefined ? undefined : boundedText(record.text, index, released)
  return { action: "reaffirm", id: record.id, date, ...(text === undefined ? {} : { text }), ...withSource }
}

export function validateAgreementSource(
  record: { readonly action: string; readonly source?: AgreementSourceEvent },
  payload: FactsPayload,
  index = 0,
): AgreementSourceEvent {
  const { source } = record
  if (!source) throw invalid(index, "source user-message identity is required")
  for (const entry of payload.entries) {
    if (entry.sessionId !== source.sessionId) continue
    for (const row of entry.entries) {
      if (row.kind !== "user" || row.source_message_id !== source.messageId) continue
      if (!row.text.trim()) throw invalid(index, "an agreement requires nonblank text from the person")
      if (transcriptOriginOf(row) === "person" && transcriptSenderOf(row) === undefined)
        return {
          sessionId: entry.sessionId,
          messageId: row.source_message_id,
          ...(row.sent_at && { sentAt: row.sent_at }),
          speaker: "person",
        }
      throw invalid(index, "an agreement requires the person's own message with no outside sender")
    }
  }
  throw invalid(index, "source must identify a user message in the extraction payload, not lead context")
}

function parseSource(value: unknown, index: number): AgreementSourceEvent {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw invalid(index, "source must be an object")
  const source: Record<string, unknown> = { ...value }
  assertKeys(source, ["sessionId", "messageId", "sentAt"], index)
  const sentAt = source.sentAt
  if (sentAt !== undefined && (typeof sentAt !== "string" || !Number.isFinite(Date.parse(sentAt))))
    throw invalid(index, "source sentAt must be a timestamp")
  if (
    typeof source.sessionId !== "string" ||
    source.sessionId.trim().length === 0 ||
    typeof source.messageId !== "string" ||
    source.messageId.trim().length === 0
  ) {
    throw invalid(index, "source requires non-empty sessionId and messageId")
  }
  return { sessionId: source.sessionId, messageId: source.messageId, ...(sentAt && { sentAt }) }
}

export function parseAgreementRecordsJsonl(
  raw: string,
  options?: { released?: boolean; payload?: FactsPayload; onRefused: (index: number) => void },
): AgreementExtractionRecord[] {
  const records: AgreementExtractionRecord[] = []
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (line.trim().length === 0) continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      throw invalid(index, "line is not valid JSON")
    }
    try {
      const record = parseAgreementRecord(value, index, options?.released)
      records.push(
        options?.payload ? { ...record, source: validateAgreementSource(record, options.payload, index) } : record,
      )
    } catch (error) {
      if (!options || !(error instanceof Error) || error.name !== "AgreementRecordValidationError") throw error
      options.onRefused(index)
    }
  }
  return records
}

export { cleanAgreementText }

export function agreementTextProblem(text: string, released = false): string | undefined {
  if (text.length === 0) return "text must be non-empty"
  if (/[\r\n\u2028\u2029]/u.test(text)) return "text must fit on one line"
  if (text.includes("<!--") || text.includes("-->")) return "text must not contain HTML comment markers"
  if ((released ? text.length : Array.from(decode(text).text).length) > AGREEMENT_TEXT_MAX_CHARS)
    return `text must be at most ${AGREEMENT_TEXT_MAX_CHARS} characters`
  return undefined
}

function boundedText(value: unknown, index: number, released = false): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined
  const text = released ? value.trim().replace(/\s+/g, " ") : cleanAgreementText(value)
  const problem = agreementTextProblem(text, released)
  if (problem !== undefined) throw invalid(index, problem)
  return text
}

function assertKeys(value: Record<string, unknown>, allowed: readonly string[], index: number): void {
  const extra = Object.keys(value).find((key) => !allowed.includes(key))
  if (extra !== undefined) throw invalid(index, `unexpected field: ${extra}`)
}

function validDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  return new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value ? value : undefined
}

function invalid(index: number, message: string): AgreementRecordValidationError {
  return new AgreementRecordValidationError(`agreement record ${index + 1}: ${message}`)
}
