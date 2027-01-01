import { messageRuleId } from "./ops"
import { decode, speakerId } from "./row-fields"

// First start, exclusive end, then any other starts of this same quote.
export type Span = readonly [number, number, ...number[]]
export type Proposal = { key: string; text: string; t: number; id?: string; span?: Span }

export function speaker(text: string) {
  const { from } = decode(text)
  return from ? "person:" + speakerId(from) : "person"
}

export function locate(message: string, quote: string): Span | undefined {
  const start = message.indexOf(quote)
  if (start < 0 || !quote) return
  const span: [number, number, ...number[]] = [start, start + quote.length]
  for (let i = message.indexOf(quote, start + 1); i >= 0; i = message.indexOf(quote, i + 1)) span.push(i)
  return span
}

function overlaps([left, end, ...more]: Span, [right, stop, ...others]: Span) {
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
export function sameInstruction(a: string, b: string) {
  const first = decode(a),
    second = decode(b)
  return (
    fold(first.text) === fold(second.text) &&
    (!first.about || !second.about || fold(first.about) === fold(second.about))
  )
}

export function sameProposal(a: Proposal, b: Proposal) {
  return (
    a.key === b.key &&
    (a.id === b.id ||
      a.id === messageRuleId(b.text, b.key) ||
      sameInstruction(a.text, b.text) ||
      !a.span ||
      !b.span ||
      overlaps(a.span, b.span))
  )
}
