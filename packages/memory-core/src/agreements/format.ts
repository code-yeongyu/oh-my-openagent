import { createHash } from "node:crypto"

import { normalizeObservationText } from "../facts/person-routing"
import { agreementTextProblem } from "./record"
import { parseAgreementEventLine } from "./events"
import type { AgreementAuthor, AgreementItem, AgreementScope, AgreementStatus } from "./types"

export interface AgreementsLedgerParse {
  readonly items: readonly AgreementItem[]
  readonly diagnostics: readonly string[]
  readonly unparsed: readonly string[]
  readonly receipts: readonly string[]
}

// Dev preserves unknown lines, but its tool guard rejects a write only if the result
// still has one. Keep the section label separate so editing the last retired line fails closed.
const RETIRED_SECTION = "<!-- Retired agreements. Use /agreements restore <id> to bring a rule back. -->"
const LINE_RE = /^-\s+\[(global|project)\]\s+(.+?)\s*(?:<!--\s*(.*?)\s*-->)?\s*$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const ID_RE = /^[0-9a-f]{10}$/

export function normalizeAgreementText(text: string): string {
  return normalizeObservationText(text)
}

export function agreementId(text: string): string {
  return createHash("sha256").update(normalizeAgreementText(text)).digest("hex").slice(0, 10)
}

export function parseAgreementsLedger(body: string): AgreementsLedgerParse {
  const items: AgreementItem[] = []
  const diagnostics: string[] = []
  const unparsed: string[] = []
  const receipts = new Set<string>()
  const proposals = new Map<string, string>()
  const seen = new Map<string, number>()
  for (const [index, raw] of body.split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (line.length === 0 || line === RETIRED_SECTION) continue
    const receipt = parseAgreementEventLine(line)
    if (receipt !== undefined) {
      receipts.add(receipt)
      continue
    }
    const proposal = /^<!-- agreement-retirement: ([0-9a-f]{10}) (.+) -->$/.exec(line)
    if (proposal?.[1] && proposal[2] && !agreementTextProblem(proposal[2]) && !proposals.has(proposal[1])) {
      proposals.set(proposal[1], proposal[2])
      continue
    }
    const match = LINE_RE.exec(line)
    const scope = match?.[1]
    const text = match?.[2]?.trim()
    if ((scope !== "global" && scope !== "project") || text === undefined || text.length === 0) {
      diagnostics.push(`line ${index + 1}: expected "- [global|project] <agreement>"`)
      unparsed.push(line)
      continue
    }
    const parsed = parseMeta(match?.[3] ?? "", text, scope)
    if (typeof parsed === "string") {
      diagnostics.push(`line ${index + 1}: ${parsed}`)
      unparsed.push(line)
      continue
    }
    const at = seen.get(parsed.id)
    if (at !== undefined) {
      diagnostics.push(`line ${index + 1}: duplicate agreement id ${parsed.id}`)
      // Older writers preserve a retired line as unparsed text after their own active lines.
      const prior = items[at]
      if (prior && (prior.status === "retired") !== (parsed.status === "retired")) {
        const retired = prior.status === "retired" ? prior : parsed
        items[at] = { ...retired, n: Math.max(prior.n, parsed.n) }
        continue
      }
      unparsed.push(line)
      continue
    }
    seen.set(parsed.id, items.length)
    items.push(parsed)
  }
  for (const [id, proposal] of proposals) {
    const at = seen.get(id)
    if (at === undefined) continue
    const item = items[at]
    if (item && item.status !== "retired") items[at] = { ...item, proposal }
  }
  return { items, diagnostics, unparsed, receipts: [...receipts] }
}

export function serializeAgreementsLedger(items: readonly AgreementItem[], unparsed: readonly string[] = []): string {
  const ordered = sortAgreements(items)
  const lines = ordered.map(serializeItem)
  const at = ordered.findIndex((item) => item.status === "retired")
  if (at >= 0) lines.splice(at, 0, RETIRED_SECTION)
  // Legacy writers preserve unknown lines but discard unknown inline metadata.
  const proposals = ordered.flatMap((item) =>
    item.proposal ? [`<!-- agreement-retirement: ${item.id} ${item.proposal} -->`] : [],
  )
  return [...lines, ...proposals, ...unparsed].join("\n")
}

export function sortAgreements(items: readonly AgreementItem[]): AgreementItem[] {
  return [...items].sort(
    (a, b) =>
      Number(a.status === "retired") - Number(b.status === "retired") ||
      authorRank(a.by) - authorRank(b.by) ||
      (a.since ?? "").localeCompare(b.since ?? "") ||
      a.id.localeCompare(b.id),
  )
}

function serializeItem(item: AgreementItem): string {
  const meta = [
    `id: ${item.id}`,
    `by: ${item.by}`,
    `n: ${item.n}`,
    ...(item.since === undefined ? [] : [`since: ${item.since}`]),
    ...(item.last === undefined ? [] : [`last: ${item.last}`]),
    `status: ${item.status}`,
    ...(item.cap ? [`cap: ${item.cap}`] : []),
  ]
  return `- [${item.scope}] ${item.text} <!-- ${meta.join("; ")} -->`
}

function authorRank(by: AgreementAuthor): number {
  return by === "human" ? 0 : 1
}

function parseMeta(raw: string, text: string, scope: AgreementScope): AgreementItem | string {
  const fields = new Map<string, string>()
  for (const segment of raw.split(";")) {
    const at = segment.indexOf(":")
    if (segment.trim().length === 0) continue
    if (at <= 0) return `metadata segment "${segment.trim()}" is not key: value`
    fields.set(segment.slice(0, at).trim(), segment.slice(at + 1).trim())
  }
  const id = fields.get("id") ?? agreementId(text)
  if (!ID_RE.test(id)) return `id must be 10 lowercase hex characters`
  const by = fields.get("by") ?? "agent"
  if (by !== "human" && by !== "agent") return `by must be human or agent`
  const n = Number(fields.get("n") ?? "0")
  if (!Number.isSafeInteger(n) || n < 0) return `n must be a non-negative integer`
  const status = fields.get("status") ?? "active"
  if (status !== "active" && status !== "needs-human" && status !== "retired")
    return "status must be active, needs-human or retired"
  const cap = fields.get("cap")
  if (cap !== undefined && (status !== "retired" || cap !== "evicted")) return "invalid cap reason"
  const since = fields.get("since")
  const last = fields.get("last")
  if (since !== undefined && !DATE_RE.test(since)) return `since must be YYYY-MM-DD`
  if (last !== undefined && !DATE_RE.test(last)) return `last must be YYYY-MM-DD`
  const statusValue: AgreementStatus = status
  return {
    id,
    scope,
    by,
    text,
    n,
    status: statusValue,
    ...(cap === undefined ? {} : { cap }),
    ...(since === undefined ? {} : { since }),
    ...(last === undefined ? {} : { last }),
  }
}
