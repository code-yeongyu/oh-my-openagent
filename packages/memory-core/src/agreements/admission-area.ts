import { areas, coverage, meaning, sameLimits } from "./meaning"
import { fieldsOf, sameSpeaker } from "./admission-match"
import type { Row } from "./project"
import type { AgreementCandidate } from "./admission"
import { ended, speakerName, type RowFields } from "./row-fields"

const particles = "(?:에(?:서)?|와|과|은|는|을|를|이|가|으?로)?(?:만|도)?"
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

function occurrences(text: string, area: string) {
  const escaped = area.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // Korean particles attach directly to the subject.
  const particle = /\p{Script=Hangul}$/u.test(area) ? particles : ""
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}+#])${escaped}${particle}(?![\\p{L}\\p{N}+#])`, "gu")
  return [...text.matchAll(pattern)].map((m) => ({ start: m.index, end: m.index + m[0].length }))
}

// “New York too” names only New York. “New York instead of York” also names York separately.
function removedAreas(text: string, before: string[], after: string[]) {
  const added = after.flatMap((name) => occurrences(text, name))
  // The proposed list can say “X와 Y” while the speaker says “X에만 … Y로 바꿔”.
  // Look for Y separately only after a known item, never by splitting arbitrary Korean words.
  for (const name of after)
    for (const old of before)
      if (name.startsWith(old + "와 ") || name.startsWith(old + "과 "))
        added.push(...occurrences(text, name.slice(old.length + 2)))
  const only = added.filter(
    ({ start, end }) =>
      /(?<!\bnot )\bonly (?:for )?$/u.test(text.slice(0, start)) || /^로? 바꿔/u.test(text.slice(end)),
  )
  const mentions = before.flatMap((name) => occurrences(text, name).map((span) => ({ ...span, name })))
  const removed = new Set<string>()
  let last = -1
  for (const { start, end, name } of mentions.sort((a, b) => a.start - b.start)) {
    if (added.some((span) => span.start <= start && end <= span.end)) continue
    const prefix = text.slice(0, start)
    if (
      only.some((span) => !/[.!?。！？;]/u.test(text.slice(Math.min(end, span.end), Math.max(start, span.start)))) ||
      /(?<!\bnot )\b(?:instead of|not|no longer|rather than) (?:for )?$/u.test(prefix) ||
      /^(?: 말고| 대신| 빼고| 제외)/u.test(text.slice(end)) ||
      (last >= 0 && /^,? and $/u.test(text.slice(last, start)))
    ) {
      removed.add(name)
      last = end
    }
  }
  return removed
}

/** An exception or end still matters when one list covers the other. */
export function clashes(row: Pick<Row, "text" | "literal">, next: RowFields): boolean {
  const before = meaning(fieldsOf(row))
  const proposed = meaning(next)
  if (before.from !== proposed.from || before.text !== proposed.text) return false
  const reach = coverage(before, proposed)
  return reach === "same" || (reach !== "different" && !sameLimits(before, proposed))
}

/** Compare the submitted areas before completing a replacement. Order does not change coverage. */
export function repeated(
  { action, id, replaces, applies }: AgreementCandidate,
  rows: readonly Row[],
  from: string | undefined,
  fields: RowFields | undefined,
  replacing?: Row,
) {
  const proposed = fields && meaning(fields, applies)
  let partial: Row | undefined
  for (const row of rows) {
    if (!sameSpeaker(row, from)) continue
    if (action === "restate") {
      if (id && row.ids.includes(id)) return { row, whole: true }
      continue
    }
    if (!proposed || (replaces && !row.ids.includes(replaces))) continue
    const before = meaning(fieldsOf(row), row.scope)
    if (before.text !== proposed.text) continue
    const reach = coverage(before, proposed)
    if (reach === "different" || reach === "wider") continue
    if (!sameLimits(before, proposed)) {
      // A legacy instruction without a subject can agree without authorizing a renewal.
      if (!before.about.length && !before.except.length && before.until === undefined) partial ??= row
      continue
    }
    if (reach === "part") {
      partial ??= row
      continue
    }
    return { row, whole: !proposed.scope || proposed.scope === before.scope || row === replacing }
  }
  if (partial) return { row: partial, whole: false }
}

/** Only an explicit replacement can remove an area named in the quote. */
export function replacementArea(old: Row, next: RowFields, quote: string, extending: boolean): RowFields | "overflow" {
  const original = fieldsOf(old)
  const before = meaning(original)
  const proposed = meaning(next)
  if (!before.about.length || before.from !== proposed.from || before.text !== proposed.text) return next
  const words = quote.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ")
  if (
    (proposed.about.length === 1 && proposed.about[0] === "everywhere") ||
    (!next.about && occurrences(words, "everywhere").length)
  ) {
    const { about: _area, ...unlimited } = next
    return unlimited
  }
  if (!next.about) return next
  const removed = !extending && removedAreas(words, before.about, proposed.about)
  const missing = [...areas(original.about)].flatMap(([key, name]) =>
    proposed.about.includes(key) || (removed && removed.has(key)) ? [] : [name],
  )
  if (!missing.length) return next
  const about = [...missing, next.about].join(", ")
  return Array.from(about).length > 120 ? "overflow" : { ...next, about }
}
