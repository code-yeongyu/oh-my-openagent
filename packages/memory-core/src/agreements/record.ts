import { canonicalInput as cleanAgreementText, decode, encode } from "./row-fields"
import type { FactsPayload } from "../facts/extraction"
import { messageKey } from "./ops"
import { project } from "./project"
import { proposedId } from "./admission"
import type { AdmissionContext, AdmissionEvidence, AdmissionResult, AgreementCandidate } from "./admission"
import { isTranscriptTimestamp, transcriptOriginOf, transcriptSenderOf } from "../journal/entries"
import {
  AGREEMENT_TEXT_MAX_CHARS,
  type AgreementExtractionRecord,
  type AgreementSourceEvent,
  type AgreementScope,
} from "./types"

export class AgreementRecordValidationError extends Error {
  override readonly name = "AgreementRecordValidationError"
}

export function parseAgreementRecord(value: unknown, index: number, released = false): AgreementExtractionRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw invalid(index, "record must be an object")
  const record: Record<string, unknown> = { ...value }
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
  return parseRecords(
    raw,
    (value, index) => {
      const record = parseAgreementRecord(value, index, options?.released)
      return options?.payload ? { ...record, source: validateAgreementSource(record, options.payload, index) } : record
    },
    options?.onRefused,
  )
}

type Verdict = "yes" | "no_target" | "bypass"
export type AgreementCheck =
  Verdict | { verdict: Verdict; scope?: AgreementScope; approvedScope?: AgreementScope; joined?: string }

// Recheck this at commit as the ledger may have changed since extraction.
export function needsAgreementCheck({ outcome, checkReplacement }: AdmissionResult): boolean {
  return (
    checkReplacement === true ||
    outcome === "admitted" ||
    outcome === "superseded" ||
    outcome === "held_ledger_full" ||
    outcome === "held_no_target" ||
    outcome === "held_unknown_speaker"
  )
}

/** Only the candidate is saved. The parent binds its evidence when opening the extraction. */
export interface AgreementProposal {
  readonly check?: AgreementCheck
  readonly candidate: AgreementCandidate
  readonly evidence: AdmissionContext["evidence"]
  onRefused(): void
}

export function proposalMessage({ source }: AgreementCandidate, evidence: AdmissionContext["evidence"]) {
  const { sessionId, messageId } = source
  const sent = Date.parse(evidence(sessionId, messageId)?.sentAt ?? "")
  return Number.isFinite(sent) ? messageKey(messageId, sent) : JSON.stringify([messageId, sessionId])
}

export function parseAgreementProposalsJsonl(
  raw: string,
  payload: FactsPayload,
  onRefused: (index: number) => void,
): AgreementProposal[] {
  const evidence = agreementEvidence(payload)
  const sent = ({ candidate: { source } }: AgreementProposal) =>
    Date.parse(evidence(source.sessionId, source.messageId)?.sentAt ?? "") || 0
  const records = parseRecords(
    raw,
    (value, index) => ({
      candidate: parseAgreementProposal(value, index),
      evidence,
      onRefused: () => onRefused(index),
    }),
    onRefused,
  )
  return [...new Map(records.map((r) => [JSON.stringify(r.candidate), r])).values()].sort((a, b) => sent(a) - sent(b))
}

function parseRecords<T>(
  raw: string,
  parse: (value: unknown, index: number) => T,
  onRefused?: (index: number) => void,
): T[] {
  const records: T[] = []
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (line.trim().length === 0) continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      throw invalid(index, "line is not valid JSON")
    }
    try {
      records.push(parse(value, index))
    } catch (error) {
      if (!onRefused || !(error instanceof Error) || error.name !== "AgreementRecordValidationError") throw error
      onRefused(index)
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

// A lead can identify a subject, but has no quotable words in this extraction.
export function agreementEvidence(payload: FactsPayload): AdmissionContext["evidence"] {
  const rows = new Map<string, AdmissionEvidence>()
  const key = (session: string, message: string) => JSON.stringify([session, message])
  for (const { sessionId, entries, lead } of payload.entries) {
    if (lead) {
      const id = key(sessionId, lead.source_message_id)
      if (!rows.has(id)) rows.set(id, { origin: "unknown" })
    }
    for (const row of entries) {
      const id = key(sessionId, row.source_message_id)
      if (row.kind !== "user") {
        if (!rows.has(id)) rows.set(id, { origin: "agent" })
        continue
      }
      const sender = transcriptSenderOf(row)
      rows.set(id, {
        origin: transcriptOriginOf(row),
        text: row.text,
        ...(sender && { sender }),
        ...(isTranscriptTimestamp(row.sent_at) && { sentAt: row.sent_at }),
      })
    }
  }
  return (session, message) => rows.get(key(session, message))
}

// The session validates arguments before calling the tool. The writer reads the same fields on replay.
export function agreementActionFields(input: Record<string, unknown>): Record<string, unknown> {
  const { action, id, quote, source, date, reason, about } = input
  if (action === "extend") return { action, id, quote, source, date, about }
  if (action === "new") {
    const { reason: _ignored, ...fields } = input
    return fields
  }
  if (action !== "restate" && action !== "broken" && action !== "propose-retire") return input
  return { action, id, quote, source, date, ...(action === "propose-retire" && { reason }) }
}

export function parseAgreementProposal(value: unknown, index: number): AgreementCandidate {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(index, "expected a proposal")
  const r = agreementActionFields({ ...value })
  const fields = [
    "id",
    "applies",
    "text",
    "reason",
    "about",
    "about_message_id",
    "except",
    "until",
    "replaces",
    "conflicts_with",
  ]
  assertKeys(r, ["action", "date", "source", "quote", ...fields], index)
  for (const key of fields) {
    const field = r[key]
    if (field === null || (typeof field === "string" && !field.trim()) || (Array.isArray(field) && !field.length))
      delete r[key]
  }
  const { action, applies, quote, except } = r
  if (
    action !== "new" &&
    action !== "extend" &&
    action !== "restate" &&
    action !== "broken" &&
    action !== "propose-retire"
  )
    throw invalid(index, "unknown action")
  const date = r.date
  if (typeof date !== "string" || !isTranscriptTimestamp(date + "T00:00:00Z"))
    throw invalid(index, "date must be YYYY-MM-DD")
  const source = parseSource(r.source, index)
  if (source.sentAt !== undefined) throw invalid(index, "the parent supplies message times")
  if (typeof quote !== "string" || !quote.trim()) throw invalid(index, "quote the cited message word for word")
  if (applies !== undefined && applies !== "project" && applies !== "global") throw invalid(index, "invalid scope")
  const optional = (key: string) => {
    const field = r[key]
    if (field === undefined) return
    if (typeof field !== "string" || !field.trim()) throw invalid(index, "invalid " + key)
    return field
  }
  const id = action === "new" && typeof r.id === "string" && !/^[a-f0-9]{10}$/.test(r.id) ? undefined : optional("id")
  const replaces = optional("replaces")
  const conflictsWith = optional("conflicts_with")
  if (id && !/^[a-f0-9]{10}$/.test(id)) throw invalid(index, "use an existing agreement id")
  if (action === "extend") {
    if (!id) throw invalid(index, "supply the rule id")
    const about = optional("about")?.trim()
    if (!about || Array.from(about).length > 120)
      throw invalid(index, "supply the new area in about (up to 120 characters)")
    return { action, date, source, quote, id, about }
  }
  const text = boundedText(r.text, index)
  const reason = boundedText(r.reason, index)
  if (action === "new" && (!text || !applies)) throw invalid(index, "new requires text and applies")
  if (action !== "new" && !id) throw invalid(index, "supply the rule id")
  if (action === "propose-retire" && !reason) throw invalid(index, "supply a reason")
  const about = optional("about")
  const aboutMessageId = optional("about_message_id")
  const until = optional("until")
  if (except !== undefined && (!Array.isArray(except) || !except.every((part) => typeof part === "string")))
    throw invalid(index, "except must be a list of exceptions")
  try {
    if (text)
      encode({
        text: decode(text).text,
        ...(about && { about }),
        ...(except && { except }),
        ...(until && until !== "task" && { until }),
      })
  } catch {
    throw invalid(index, "check the subject, exceptions and end")
  }
  return {
    action,
    date,
    source,
    quote,
    ...(id && { id }),
    ...(text && { text }),
    ...(applies && { applies }),
    ...(reason && { reason }),
    ...(about && { about }),
    ...(aboutMessageId && { aboutMessageId }),
    ...(except && { except }),
    ...(until && { until }),
    ...(replaces && { replaces }),
    ...(conflictsWith && { conflictsWith }),
  }
}

// Only completed messages can supply ids to a later message of this batch.
export class BatchTargets {
  private readonly original: Set<string>
  private readonly fresh = new Map<string, string>()
  private readonly extended = new Map<string, string>()

  constructor(ops: AdmissionContext["ops"]) {
    this.original = new Set(ops.flatMap((o) => ("id" in o ? [o.id] : [])))
  }

  resolve(candidate: AgreementCandidate) {
    const mapped = { ...candidate }
    for (const field of ["id", "replaces", "conflictsWith"] as const) {
      const id = mapped[field]
      if (id) mapped[field] = this.fresh.get(id) ?? id
    }
    if (mapped.action === "extend" && mapped.id) mapped.id = this.extended.get(mapped.id) ?? mapped.id
    return mapped
  }

  record(candidate: AgreementCandidate, decision: AdmissionResult, evidence: AdmissionContext["evidence"]) {
    if (!decision.id) return
    if (candidate.action === "new") {
      const id = proposedId(candidate, evidence)
      if (id && !this.original.has(id)) this.fresh.set(id, decision.id)
    }
    if (candidate.action !== "extend" || decision.outcome !== "superseded") return
    for (const op of decision.ops) {
      if (op.op !== "retire" || op.to !== decision.id) continue
      for (const [id, current] of this.extended) if (current === op.id) this.extended.set(id, decision.id)
      this.extended.set(op.id, decision.id)
    }
  }
}

// Resolve against the ledger at the start of the message.
export function resolveAgreementTargets(
  candidate: AgreementCandidate,
  { ops, policy }: Pick<AdmissionContext, "ops" | "policy">,
): AgreementCandidate | string {
  const { action, id, replaces, conflictsWith } = candidate
  if (!replaces && !conflictsWith && !(action === "new" && id)) return candidate
  const { rules } = project(ops, { threshold: policy.needsHumanThreshold })
  const known = (target: string) => rules.has(target) && rules.get(target)?.state !== "gone"
  if (replaces && !known(replaces)) return "replaces must be an id from agreements; leave it out for a new rule"
  if (conflictsWith && !known(conflictsWith))
    return "conflicts_with must be an id from agreements; leave it out for a new rule"
  if (action === "new" && id && !known(id)) {
    const { id: _ignored, ...rule } = candidate
    return rule
  }
  return candidate
}
