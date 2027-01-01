import { fieldsOf, sameSpeaker } from "./admission-match"
import type { Row } from "./project"
import type { RowFields } from "./row-fields"

function fold(text: string) {
  return text.trim().toLowerCase().replace(/\s+/gu, " ")
}

function mentions(text: string, area: string) {
  const escaped = fold(area).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // Korean particles attach directly to the subject.
  const particle = /\p{Script=Hangul}$/u.test(area) ? "(?:에(?:서)?|와|과|은|는|을|를|이|가|으?로)?(?:만|도)?" : ""
  return new RegExp(`(?<![\\p{L}\\p{N}+#])${escaped}${particle}(?![\\p{L}\\p{N}+#])`, "u").test(fold(text))
}

export function areas(subject: string) {
  return subject.split(/,\s*(?:and\s+)?|\s+and\s+/iu)
}

export function coversArea(before: RowFields, area: string): boolean {
  return !before.about || areas(before.about).some((part) => fold(part) === fold(area))
}

/** Only an explicit replacement can remove an area named in the quote. */
export function replacementArea(old: Row, next: RowFields, quote: string, extending: boolean): RowFields | "overflow" {
  const before = fieldsOf(old)
  if (!before.about || !sameSpeaker(old, next.from) || fold(before.text) !== fold(next.text)) return next
  if (fold(next.about ?? "") === "everywhere" || (!next.about && mentions(quote, "everywhere"))) {
    const { about: _area, ...unlimited } = next
    return unlimited
  }
  if (!next.about || (!extending && mentions(quote, before.about))) return next
  const included = new Set(areas(next.about).map(fold))
  const missing = areas(before.about).filter((area) => !included.has(fold(area)))
  if (!missing.length) return next
  const about = [...missing, next.about].join(", ")
  return Array.from(about).length > 120 ? "overflow" : { ...next, about }
}
