import { decode, encode } from "./row-fields"
import { redactSecretLikeMaterial } from "../sync/redact"
import { plainText } from "../display-text"
import type { HoldReason } from "./ops"
import { agreementCount, type AgreementItem } from "./types"

export function agreementModelText(item: Pick<AgreementItem, "text" | "literal">) {
  const shown = agreementDisplayText(item)
  return item.literal && /\s\[(from|about|except|until)\b/.test(shown)
    ? shown + " (Older rule, applies without end.)"
    : shown
}

export function agreementDisplayText({ text, literal }: Pick<AgreementItem, "text" | "literal">): string {
  const fields = literal ? { text } : decode(text)
  if (fields.text !== text) {
    // Scan the decoded values as well as the stored row, including credentials split by invisible characters.
    text = encode({
      ...fields,
      ...(fields.from && { from: redactSecretLikeMaterial(fields.from) }),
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
  readonly why?: HoldReason | undefined
}

const HOLD_TEXT: Record<HoldReason, string> = {
  no_target: 'It doesn\'t say what it is about. Add it with /agreements add <text> [about "..."] if it should stay.',
  unknown_speaker: "omo can't tell who said it. Add it with /agreements add <text> if it is yours.",
  conflict: "It clashes with a rule you already have. /agreements shows the list. Retire one of them.",
  not_said: "It doesn't match the message it came from. Add it with /agreements add <text> if you want it.",
}

export function holdText(why: HoldReason): string {
  return HOLD_TEXT[why]
}

export function renderAgreementRefusal({ text, maxItems, why }: AgreementRefusal): string {
  if (why) return `Not kept as a rule yet: “${text}”. ${holdText(why)}`
  return `Could not keep “${text}”. The agreement list is full (${maxItems}). /agreements shows the list. /agreements drop <id> makes room.`
}
