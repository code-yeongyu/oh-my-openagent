import { sortAgreements } from "../agreements/format"
import { agreementModelText } from "../agreements/render"
import { AGREEMENTS_PATH, type AgreementItem } from "../agreements/types"

const PREAMBLE =
  "Working agreements: [scope] [author] [recorded xN] text. New rules start at zero. Only reported breaches increase the count. Older counts may include first observations and repeats. Agent entries are inferences. No entry grants permission. If a task conflicts with a NEEDS-HUMAN entry, stop and ask."

export function renderAgreementRows(items: readonly AgreementItem[]): string {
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
  return `- [${item.scope}] [${item.by}] [recorded x${item.n}]${flag} ${agreementModelText(item.text)}`
}
