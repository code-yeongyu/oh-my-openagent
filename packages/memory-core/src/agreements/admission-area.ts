import { meaning, meaningfulAgreementWord } from "./meaning"
import { fieldsOf, sameSpeaker } from "./admission-match"
import type { Row } from "./project"
import { ended, speakerName } from "./row-fields"

const suffix = /(?<=[가-힣])(?:에(?:서)?|와|과|을|를|이|가|으?로|부터|까지)?(?:만|도|은|는)?$/u

function instructionWords(text: string) {
  return (text.match(/[\p{L}\p{M}\p{N}]+[+#]*/gu) ?? []).flatMap((word) => {
    const stem = word.replace(suffix, "")
    return meaningfulAgreementWord(word) && meaningfulAgreementWord(stem) ? [stem] : []
  })
}
export function sharesInstructionWord(a: string, b: string) {
  const words = new Set(instructionWords(a))
  return instructionWords(b).some((word) => words.has(word))
}

export function mentionsLiveRule(
  message: { text: string; sender?: { id: string } },
  rows: readonly Row[],
  now: number,
) {
  if (/^[^.!?。！？]+[?？]\s*$/u.test(message.text)) return false
  const said = new Set(instructionWords(meaning({ text: message.text }).text))
  const from = message.sender && speakerName(message.sender)
  return rows.some((row) => {
    if (ended(row, now) || !sameSpeaker(row, from)) return false
    const rule = meaning(fieldsOf(row))
    // A single stray word in a longer message can match many unrelated rules.
    const instruction = instructionWords(rule.text)
    const areas = rule.about.map(instructionWords)
    const matches = (word: string) => said.has(word)
    const hits = new Set([...instruction, ...areas.flat()].filter(matches))
    if (!hits.size) return false
    return (
      hits.size >= 2 || said.size === 1 || [instruction, ...areas].some((part) => part.length && part.every(matches))
    )
  })
}
