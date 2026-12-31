import { plainText } from "../display-text"
import { agreementCount, type AgreementItem } from "./types"

export function agreementModelText(text: string): string {
  return plainText(text).replace(/[\t\n]/g, " ")
}

export function renderAgreementLine(item: AgreementItem): string {
  const flag = item.status === "needs-human" ? " NEEDS-HUMAN:" : ""
  return `- [${item.scope}] [${item.by}] [recorded x${agreementCount(item.n)}]${flag} ${agreementModelText(item.text)}`
}

export interface AgreementRefusal {
  readonly eventKey?: string | undefined
  readonly text: string
  readonly maxItems: number
}

export function renderAgreementRefusal({ text, maxItems }: AgreementRefusal): string {
  return `Could not keep “${text}”. The agreement list is full (${maxItems}). /agreements shows the list. /agreements drop <id> makes room.`
}
