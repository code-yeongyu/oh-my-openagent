import { meaning } from "./meaning"
import { fieldsOf, sameSpeaker } from "./admission-match"
import type { Row } from "./project"
import { ended, speakerName } from "./row-fields"

const suffix = /(?<=[가-힣])(?:에(?:서)?|와|과|을|를|이|가|으?로|부터|까지)?(?:만|도|은|는)?$/u

export function mentionsLiveRule(
  message: { text: string; sender?: { id: string } },
  rows: readonly Row[],
  meaningful: (word: string) => boolean,
  now: number,
) {
  if (/^[^.!?。！？]+[?？]\s*$/u.test(message.text)) return false
  const tokens = (text: string) =>
    (text.match(/[\p{L}\p{M}\p{N}]+[+#]*/gu) ?? []).flatMap((word) => {
      const stem = word.replace(suffix, "")
      return meaningful(word) && meaningful(stem) ? [stem] : []
    })
  const said = new Set(tokens(meaning({ text: message.text }).text))
  const from = message.sender && speakerName(message.sender)
  return rows.some((row) => {
    if (ended(row, now) || !sameSpeaker(row, from)) return false
    const rule = meaning(fieldsOf(row))
    // A single stray word in a longer message can match many unrelated rules.
    const instruction = tokens(rule.text)
    const areas = rule.about.map(tokens)
    const matches = (word: string) => said.has(word)
    const hits = new Set([...instruction, ...areas.flat()].filter(matches))
    if (!hits.size) return false
    return (
      hits.size >= 2 || said.size === 1 || [instruction, ...areas].some((part) => part.length && part.every(matches))
    )
  })
}
