import { decode, encode } from "./row-fields"
import { redactSecretLikeMaterial } from "../sync/redact"
import { plainText } from "../display-text"
import { agreementCount, type AgreementItem } from "./types"

export function agreementModelText(item: Pick<AgreementItem, "text" | "literal">) {
  const shown = agreementDisplayText(item)
  return item.literal && /\s\[(about|except|until)\b/.test(shown)
    ? shown + " (Older rule, applies without end.)"
    : shown
}

export function agreementDisplayText({ text, literal }: Pick<AgreementItem, "text" | "literal">): string {
  const fields = literal ? { text } : decode(text)
  if (fields.text !== text) {
    // Scan the decoded values as well as the stored row, including credentials split by invisible characters.
    text = encode({
      ...fields,
      ...(fields.about && { about: redactSecretLikeMaterial(fields.about) }),
      ...(fields.except && { except: fields.except.map(redactSecretLikeMaterial) }),
    })
  }
  return plainText(text).replace(/[\t\n]/g, " ")
}

export function renderAgreementLine(item: AgreementItem): string {
  const flag = item.status === "needs-human" ? " NEEDS-HUMAN:" : ""
  return `- [${item.scope}] [${item.by}] [recorded x${agreementCount(item.n)}]${flag} ${agreementModelText(item)}`
}

export interface AgreementRefusal {
  readonly eventKey?: string | undefined
  readonly text: string
  readonly maxItems: number
}

export function renderAgreementRefusal({ text, maxItems }: AgreementRefusal): string {
  return `Could not keep “${text}”. The agreement list is full (${maxItems}). /agreements shows the list. /agreements drop <id> makes room.`
}
