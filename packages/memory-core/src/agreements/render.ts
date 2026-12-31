import { decode } from "./row-fields"
import { redactSecretLikeMaterial } from "../sync/redact"
import { plainText } from "../display-text"
import { agreementCount, type AgreementItem } from "./types"

export function agreementModelText(text: string): string {
  const base = decode(text).text
  if (base !== text) {
    // Mask split credentials before escaping the characters that separated them.
    const suffix = redactSecretLikeMaterial(text.slice(base.length)).replace(
      /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\ufff9-\ufffb]/gu,
      (value) =>
        value
          .split("")
          .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
          .join(""),
    )
    text = base + suffix
  }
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
