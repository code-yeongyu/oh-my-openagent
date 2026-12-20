import { formatRow, LEDGER_HEADER, parseLedger, type LedgerRow, IMAGES } from "./hosted-macos-live-ledger.ts"
import { SPACE_ROWS, type SpaceRow } from "./hosted-macos-spaces-grade.ts"

export const SAFE_LEDGER_HEADER = LEDGER_HEADER
export const SAFE_REASON_CODES = [
  "MEASURED_CONFIRM",
  "MEASURED_CONTRADICT",
  "UNMEASURED_PRECONDITION",
  "no_second_space",
  "target_on_current_space",
] as const
export type SafeReasonCode = (typeof SAFE_REASON_CODES)[number]

export type SafeSpaceRow = LedgerRow<SpaceRow>

const reasonCode = (row: SafeSpaceRow): SafeReasonCode => {
  if (row.verdict === "CONFIRMS") return "MEASURED_CONFIRM"
  if (row.verdict === "CONTRADICTS") return "MEASURED_CONTRADICT"
  if (row.evidence === "no_second_space" || row.evidence.startsWith("no_second_space:")) return "no_second_space"
  if (row.evidence === "target_on_current_space" || row.evidence.startsWith("target_on_current_space:"))
    return "target_on_current_space"
  return "UNMEASURED_PRECONDITION"
}

function runLink(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && /\/actions\/runs\/\d+\/attempts\/\d+$/.test(url.pathname)
  } catch {
    return false
  }
}

export function sanitizeSpaceLedger(text: string, image: string, link: string): string {
  if (!(IMAGES as readonly string[]).includes(image)) throw new Error(`unsupported image ${image}`)
  if (!runLink(link)) throw new Error("invalid public run link")
  const rows = parseLedger(text, SPACE_ROWS)
  if (rows.length !== SPACE_ROWS.length) throw new Error(`expected ${SPACE_ROWS.length} rows, got ${rows.length}`)
  const seen = new Set<string>()
  for (const row of rows) {
    if (row.image !== image) throw new Error(`wrong image ${row.image}`)
    if (seen.has(row.question)) throw new Error(`duplicate row ${row.question}`)
    seen.add(row.question)
  }
  if (seen.size !== SPACE_ROWS.length || SPACE_ROWS.some((question) => !seen.has(question)))
    throw new Error("incomplete row set")
  const safe = rows.map((row) => ({
    question: row.question,
    image: row.image,
    verdict: row.verdict,
    evidence: reasonCode(row),
    rerun: link,
  }))
  return `${[SAFE_LEDGER_HEADER, ...safe.map(formatRow)].join("\n")}\n`
}

export function unmeasuredBaseline(image: string, link: string): string {
  if (!(IMAGES as readonly string[]).includes(image)) throw new Error(`unsupported image ${image}`)
  if (!runLink(link)) throw new Error("invalid public run link")
  const rows: SafeSpaceRow[] = SPACE_ROWS.map((question) => ({
    question,
    image,
    verdict: "UNMEASURED",
    evidence: "UNMEASURED_PRECONDITION",
    rerun: link,
  }))
  return `${[SAFE_LEDGER_HEADER, ...rows.map(formatRow)].join("\n")}\n`
}

export function safeRows(text: string): SafeSpaceRow[] {
  const rows = parseLedger(text, SPACE_ROWS)
  for (const row of rows) {
    if (!(SAFE_REASON_CODES as readonly string[]).includes(row.evidence))
      throw new Error(`unsafe reason code ${row.evidence}`)
    if (!runLink(row.rerun)) throw new Error("invalid public run link")
  }
  return rows
}
