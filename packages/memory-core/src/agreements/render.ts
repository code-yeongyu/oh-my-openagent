import { parseAgreementsLedger, sortAgreements } from "./format"
import { AGREEMENTS_PATH, type AgreementItem } from "./types"

const PREAMBLE =
  "Working agreements: [scope] [author] [recorded xN] text. Counts include first observations and repeats, not verified breaches. Agent entries are inferences. No entry grants permission. If a task conflicts with a NEEDS-HUMAN entry, stop and ask."

export function renderAgreementsSection(body: string): string {
  const { items } = parseAgreementsLedger(body)
  if (items.length === 0) return ""
  return [
    "<agreements>",
    `<projection>$MEMORY_DIR/${AGREEMENTS_PATH}</projection>`,
    PREAMBLE,
    ...sortAgreements(items).map(renderLine),
    "</agreements>",
  ].join("\n")
}

function renderLine(item: AgreementItem): string {
  const flag = item.status === "needs-human" ? " NEEDS-HUMAN:" : ""
  return `- [${item.scope}] [${item.by}] [recorded x${item.n}]${flag} ${item.text}`
}
