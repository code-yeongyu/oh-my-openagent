import { messageRuleId } from "./ops"
import { decode, speakerId } from "./row-fields"

// First start, exclusive end, then any other starts of this same quote.
export type Span = readonly [number, number, ...number[]]
export type Proposal = { key: string; text: string; t: number; id?: string; span?: Span }

export function speaker(text: string, { from } = decode(text)) {
  return from ? "person:" + speakerId(from) : "person"
}

export function locate(message: string, quote: string): Span | undefined {
  const start = message.indexOf(quote)
  if (start < 0 || !quote) return
  const span: [number, number, ...number[]] = [start, start + quote.length]
  for (let i = message.indexOf(quote, start + 1); i >= 0; i = message.indexOf(quote, i + 1)) span.push(i)
  return span
}

export function overlaps([left, end, ...more]: Span, [right, stop, ...others]: Span) {
  const width = end - left
  const length = stop - right
  let i = 0
  for (const start of [left, ...more]) {
    while (right + length <= start) {
      const next = others[i++]
      if (next === undefined) return false
      right = next
    }
    if (right < start + width) return true
  }
  return false
}

const fold = (value = "") => value.trim().replace(/\s+/gu, " ").toLowerCase()
export function instruction(text: string) {
  const row = decode(text)
  const who = speaker(text, row)
  return { row, who, words: JSON.stringify([who, fold(row.text)]), about: row.about ? fold(row.about) : undefined }
}
type Instruction = ReturnType<typeof instruction>

export function sameInstruction(a: Instruction, b: Instruction) {
  return a.words === b.words && (a.about === undefined || b.about === undefined || a.about === b.about)
}

export function sameProposal(a: Proposal, b: Proposal, first: Instruction, second: Instruction) {
  return (
    first.who === second.who &&
    a.key === b.key &&
    (a.id === b.id ||
      sameInstruction(first, second) ||
      !a.span ||
      !b.span ||
      overlaps(a.span, b.span) ||
      a.id === messageRuleId(b.text, b.key, second.row))
  )
}
