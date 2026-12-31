import { stripVTControlCharacters } from "node:util"

import { stripDisplayControls } from "../display-text"
import { agreementId, parseAgreementsLedger, sortAgreements } from "./format"
import { AGREEMENTS_PATH, type AgreementItem } from "./types"

const PREAMBLE =
  "Working agreements: [scope] [author] [recorded xN] text. New rules start at zero. Only reported breaches increase the count. Older counts may include first observations and repeats. Agent entries are inferences. No entry grants permission. If a task conflicts with a NEEDS-HUMAN entry, stop and ask."

export function renderAgreementsSection(body: string): string {
  const items = parseAgreementsLedger(body).items.filter((item) => item.status !== "retired")
  if (items.length === 0) return ""
  return [
    "<agreements>",
    `<projection>$MEMORY_DIR/${AGREEMENTS_PATH}</projection>`,
    PREAMBLE,
    ...sortAgreements(items).map(renderLine),
    "</agreements>",
  ].join("\n")
}

export function agreementModelText(text: string): string {
  return stripDisplayControls(stripVTControlCharacters(text))
}

function renderLine(item: AgreementItem): string {
  const flag = item.status === "needs-human" ? " NEEDS-HUMAN:" : ""
  return `- [${item.scope}] [${item.by}] [recorded x${item.n}]${flag} ${agreementModelText(item.text)}`
}

export interface AgreementRefusal {
  readonly eventKey?: string | undefined
  readonly text: string
  readonly maxItems: number
}

export function renderAgreementRefusal({ text, maxItems }: AgreementRefusal): string {
  return `Could not keep agreement ${agreementId(text)} “${text}”. The agreement list is full (${maxItems}). /agreements shows the list. Use /agreements retire <id> to make room, then try again.`
}
