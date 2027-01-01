import { fieldsOf, sameSpeaker } from "./admission-match"
import type { Row } from "./project"
import type { RowFields } from "./row-fields"

function fold(text: string) {
  return text.trim().toLowerCase().replace(/\s+/gu, " ")
}

function mentions(text: string, area: string) {
  const escaped = fold(area).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![\\p{L}\\p{N}+#])${escaped}(?![\\p{L}\\p{N}+#])`, "u").test(fold(text))
}

/** A further area extends the instruction unless the person spoke about the old area too. */
export function replacementArea(old: Row, next: RowFields, quote: string): RowFields | "overflow" {
  const before = fieldsOf(old)
  if (!before.about || !sameSpeaker(old, next.from) || fold(before.text) !== fold(next.text)) return next
  if (fold(next.about ?? "") === "everywhere" || (!next.about && mentions(quote, "everywhere"))) {
    const { about: _area, ...unlimited } = next
    return unlimited
  }
  if (!next.about || mentions(quote, before.about)) return next
  const missing = before.about.split(", ").filter((area) => !mentions(next.about ?? "", area))
  if (!missing.length) return next
  const about = [...missing, next.about].join(", ")
  return Array.from(about).length > 120 ? "overflow" : { ...next, about }
}
