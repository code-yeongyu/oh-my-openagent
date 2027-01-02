const MAX_CHARACTERS = 40

/** Line breaks, tabs and every other control character, with the blanks around them. */
const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}\p{White_Space}]+/gu
/** What changes a text without being seen: marks of direction, zero-width and unassigned characters, blank letters. */
const HIDDEN = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu
/** Every quotation mark, and the primes that look like one. */
const QUOTES = /[\p{Quotation_Mark}\u02ba\u02ee\u2033\u2036]/gu
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u

/**
 * A name that an app chose for itself, for a sentence the user decides on: one short line in quotation marks that the
 * name cannot close, or `undefined` when nothing of it shows. Every text of an app goes through here before a user
 * reads it in a question or a notice.
 */
export function quotedName(name: string | undefined): string | undefined {
  const line = (name ?? "").replace(BREAKS, " ").replace(HIDDEN, "").replace(QUOTES, "'").replace(/ {2,}/g, " ").trim()
  if (!VISIBLE.test(line)) return undefined
  const characters = [...line]
  const shown = characters.length > MAX_CHARACTERS ? `${characters.slice(0, MAX_CHARACTERS - 1).join("")}…` : line
  return `"${shown}"`
}
