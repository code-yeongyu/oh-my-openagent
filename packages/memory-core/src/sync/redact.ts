/**
 * Secret-like material scanner and redactor for the memory boundary.
 *
 * One exported scanner with span reporting, shared by every surface that must
 * refuse or mask secret-like text: the sync mirror, the compiled projection,
 * recall hints, command output, and the commit gates. Matching runs on a
 * normalised shadow of the input (format characters and zero-width codepoints
 * stripped, non-breaking spaces folded) so split or visually obfuscated
 * credentials cannot evade it, and spans map back to the original string so
 * masking rewrites the original bytes. The matched text is never logged or
 * returned - only the pattern class and the span.
 */

const MASK = "***"

export type SecretPatternClass =
  | "aws_access_key"
  | "credential_assignment"
  | "authorization_header"
  | "openai_key"
  | "vendor_token"
  | "pem_block"
  | "split_credential_assignment"

export interface SecretMatch {
  readonly class: SecretPatternClass
  readonly start: number
  readonly end: number
}

/**
 * The value tail of the assignment-style classes stops at whitespace, quotes,
 * angle brackets, commas and closing delimiters, so a credential inside a JSON
 * string, an XML attribute or a Markdown link stays delimited and the
 * surrounding text survives masking.
 */
const SECRET_VALUE_TAIL = "[^\\s\"'<>,}\\])]"

const VALUE_END = "(?![^\\s\"'<>,}\\])])"

/**
 * An assignment whose value only REFERS to a secret (an environment lookup, a shell variable, a template
 * slot, an already-masked `[FILTERED]`, the `Bearer` scheme word, a literal such as null or example) holds no
 * credential, so describing credentials in notes and scripts is not a hit. Each reference must be the WHOLE
 * value: `process.env.X||hunter2`, `{{x}}secret` and `nullable-9fQ2...` keep the literal after the reference
 * and still match. `memfs/hooks-scripts.ts` mirrors this list as its ERE exclusion.
 */
const REFERENCE_TOKEN = [
  "process\\.env\\.[A-Za-z_][A-Za-z0-9_]*",
  "os\\.environ(?:\\.get\\(|\\[)?",
  "env\\.[A-Za-z_][A-Za-z0-9_]*",
  // Balanced or bare, never half: `${FOO}secret` and `[FILTERED]secret` keep the literal and must match.
  "\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}",
  "\\$[A-Za-z_][A-Za-z0-9_]*",
  "\\{\\{[^}\\n]*\\}\\}",
  "\\[(?:redacted|filtered)\\]",
  "(?:redacted|filtered)",
  "(?:bearer|changeme|placeholder|example|none|null|undefined|true|false)",
].join("|")

const REFERENCE_VALUE = `(?!(?:${REFERENCE_TOKEN})${VALUE_END})`

/**
 * A quoted value runs to its matching closing quote, so a value holding spaces or the other quote is masked whole and
 * the closing quote ends it. The reference exclusion holds for the whole quoted value; an empty or blank value, or one
 * that opens with `<` (a `<placeholder>`), is no hit, as an unquoted value starting there is none. A backslash
 * escapes the next character, so an escaped quote (`\"`) stays inside the value and only an unescaped quote closes it;
 * a run of backslashes pairs off, so `\\"` still closes. An opening quote with no closing quote on the line falls back
 * to the unquoted tail.
 */
const quotedValue = (quote: string, minLength: number): string =>
  `${quote}(?!(?:${REFERENCE_TOKEN})${quote})(?=[^\\s<${quote}])(?:\\\\[^\\r\\n]|[^${quote}\\\\\\r\\n]){${minLength},256}${quote}`

/** A key written as a JSON or YAML string (`"password": ...`) closes its quote before the separator. */
const KEY_CLOSING_QUOTE = `["']?`

/**
 * The value of an assignment-style class: double-quoted, single-quoted, or a bare tail. The bare tail may follow one
 * unclosed opening quote, which counts toward the minimum length: the pre-commit hook (memfs/hooks-scripts.ts) screens
 * such a value, so this screen must refuse it too, before the write lands (#9982).
 */
const assignedValue = (minLength: number): string =>
  `(?:${quotedValue('"', minLength)}|${quotedValue("'", minLength)}|["']${REFERENCE_VALUE}${SECRET_VALUE_TAIL}{${Math.max(1, minLength - 1)},256}|${REFERENCE_VALUE}${SECRET_VALUE_TAIL}{${minLength},256})`

export const SECRET_PATTERN_SOURCES: ReadonlyArray<readonly [ScannedPatternClass, string, string]> = [
  ["aws_access_key", "\\bAKIA[0-9A-Z]{16}\\b", ""],
  [
    "credential_assignment",
    `\\b(?:bearer|token|api[_-]?key|secret|password|passwd|pwd)${KEY_CLOSING_QUOTE}\\s*[=:]\\s*${assignedValue(1)}`,
    "i",
  ],
  ["authorization_header", `\\bAuthorization\\s*:\\s*Bearer\\s+${REFERENCE_VALUE}${SECRET_VALUE_TAIL}{1,256}`, "i"],
  ["openai_key", "\\bsk-(?:proj-)?[-_A-Za-z0-9]+\\b", ""],
  ["vendor_token", "\\b(?:ghp|github_pat|glpat|xox[baprs])[-_][-_A-Za-z0-9]+\\b", ""],
]

type ScannedPatternClass = Exclude<SecretPatternClass, "pem_block" | "split_credential_assignment">

/**
 * Whether the seam pass may skip a start that lies inside the previous accepted match of the same pattern.
 * That is safe only when the match's end does not depend on where it starts: the pattern ends in one
 * unbounded run, so any later start inside the accepted match reaches the same run end. A bounded tail (a
 * fixed length, or a value capped at 256 characters) can end past the accepted match from a later start,
 * so its starts must all be tried. A new pattern class fails to typecheck until it is given a value here.
 */
export const SEAM_SKIPS_STARTS_INSIDE_MATCH: Readonly<Record<ScannedPatternClass, boolean>> = {
  aws_access_key: false,
  credential_assignment: false,
  authorization_header: false,
  openai_key: true,
  vendor_token: true,
}

/**
 * Credential keys written with whitespace between the letters (`t o k e n`),
 * which the unsplit class cannot match. Applied only where no plain match
 * covers the span, so a normal assignment is never double-reported.
 */
const SPLIT_CREDENTIAL_ASSIGNMENT_SOURCE = `(?:a\\s*u\\s*t\\s*h\\s*o\\s*r\\s*i\\s*z\\s*a\\s*t\\s*i\\s*o\\s*n|p\\s*a\\s*s\\s*s\\s*w\\s*(?:o\\s*r\\s*)?d|s\\s*e\\s*c\\s*r\\s*e\\s*t|t\\s*o\\s*k\\s*e\\s*n|a\\s*p\\s*i\\s*[_-]?\\s*k\\s*e\\s*y)${KEY_CLOSING_QUOTE}\\s*[:=]\\s*${assignedValue(6)}`

/**
 * The characters a scan shadow does not copy as they are: C0 controls other than LF/TAB, NBSP, and Unicode format
 * characters. The walk and the check that skips the walk read this one class, so neither can miss a character that
 * the other normalises.
 */
const NORMALIZED_CHARACTER = /[\0-\x08\x0b-\x1f\xa0\p{Cf}]/u

type FormatCharacterHandling = "drop" | "separate"

/**
 * Build a scan shadow of `text`: NBSP folds to a plain space, and C0 controls other than LF/TAB and
 * Unicode format characters (zero-width codepoints, bidi controls, BOM, tag characters) are either
 * dropped, which rejoins a secret split inside a word, or turned into a space, which keeps
 * the word boundary the patterns anchor on when one glues a word character to a secret. `at(i)` is
 * the original string index of shadow unit `i`, so a span found in the shadow maps back to the exact
 * original bytes to mask.
 *
 * Most text holds no such character and is its own shadow. Returning it at once saves a slice and a regex test per
 * character, which froze a session for up to a second when a facts launch measured its queue.
 */
function normalizeForSecretScan(text: string, formatCharacters: FormatCharacterHandling): Shadow {
  if (!NORMALIZED_CHARACTER.test(text)) return { shadow: text, at: (index) => index, seams: new Set() }
  let shadow = ""
  const map: number[] = []
  const seams = new Set<number>()
  let dropped = false
  let index = 0
  // Walk by code point: a format character above U+FFFF (the tag block) is two UTF-16 units, and
  // neither lone surrogate matches \p{Cf}, so a per-unit walk would keep it in the shadow.
  for (const char of text) {
    if (!NORMALIZED_CHARACTER.test(char)) {
      if (dropped) seams.add(shadow.length)
      dropped = false
      shadow += char
      for (let unit = 0; unit < char.length; unit += 1) map.push(index + unit)
    } else if (char === "\u00a0" || formatCharacters === "separate") {
      shadow += " "
      map.push(index)
    } else {
      dropped = true
    }
    index += char.length
  }
  return { shadow, at: (index) => map[index], seams }
}

/** `seams` are the shadow indices where a dropped character used to sit, i.e. where a word boundary may be hidden. */
type Shadow = {
  readonly shadow: string
  readonly at: (index: number) => number | undefined
  readonly seams: ReadonlySet<number>
}

function originalSpan({ at }: Shadow, start: number, end: number): { start: number; end: number } | undefined {
  const originalStart = at(start)
  const originalLast = at(end - 1)
  if (originalStart === undefined || originalLast === undefined) return undefined
  return { start: originalStart, end: originalLast + 1 }
}

function patternMatches(scan: Shadow, patternClass: SecretPatternClass, source: string, flags: string): SecretMatch[] {
  const found: SecretMatch[] = []
  const pattern = new RegExp(source, `${flags}g`)
  let match: RegExpExecArray | null
  while ((match = pattern.exec(scan.shadow)) !== null) {
    const span = originalSpan(scan, match.index, match.index + match[0].length)
    if (span !== undefined) found.push({ class: patternClass, ...span })
  }
  return found
}

/**
 * "Is this span fully inside an existing match?" in O(log n): existing matches sorted by start, with the
 * running maximum end, so the check is one binary search instead of a scan of every match.
 */
function containmentIndex(matches: readonly SecretMatch[]): (span: SecretMatch) => boolean {
  const sorted = [...matches].sort((a, b) => a.start - b.start)
  const maxEnd: number[] = []
  for (const [index, match] of sorted.entries()) maxEnd.push(Math.max(match.end, maxEnd[index - 1] ?? -1))
  return (span) => {
    let low = 0
    let high = sorted.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (sorted[middle].start <= span.start) low = middle + 1
      else high = middle
    }
    return low > 0 && maxEnd[low - 1] >= span.end
  }
}

const keepUncovered = (matches: SecretMatch[], candidates: readonly SecretMatch[]): void => {
  const covered = containmentIndex(matches)
  for (const candidate of candidates) if (!covered(candidate)) matches.push(candidate)
}

const WORD = /[A-Za-z0-9_]/
const LEADING_BOUNDARY = "\\b"

/** A JS `\b` between shadow indices `end - 1` and `end`, or a seam there (a dropped character that may hide one). */
const boundaryOrSeam = (scan: Shadow, end: number): boolean =>
  scan.seams.has(end) || WORD.test(scan.shadow[end - 1] ?? "") !== WORD.test(scan.shadow[end] ?? "")

/**
 * Boundary-anchored patterns retried around the seams of the joined shadow. A dropped character that glued a
 * word to a token hides the token's boundary, and the separated scan only sees the token up to its next inner
 * character, so neither pass alone masks the whole token. A match may start at a seam (its leading `\b` is the
 * seam) or, for patterns that also end in `\b`, at a real boundary. For a pattern that ends in `\b`, the end is
 * found by walking back from the sticky match's end to the nearest position that is a boundary or a seam; that one
 * position is kept only if the whole pattern matches the span up to it, otherwise the start is dropped.
 * Starts inside the previous accepted match are skipped only for the classes marked in
 * SEAM_SKIPS_STARTS_INSIDE_MATCH; that keeps the pass linear on long runs.
 */
function seamMatches(scan: Shadow): SecretMatch[] {
  if (scan.seams.size === 0) return []
  const seams = [...scan.seams].sort((a, b) => a - b)
  const found: SecretMatch[] = []
  for (const [patternClass, source, flags] of SECRET_PATTERN_SOURCES) {
    if (!source.startsWith(LEADING_BOUNDARY)) continue
    const trailing = source.endsWith(LEADING_BOUNDARY)
    const body = source.slice(LEADING_BOUNDARY.length, trailing ? -LEADING_BOUNDARY.length : undefined)
    const sticky = new RegExp(body, `${flags}y`)
    const whole = new RegExp(`^(?:${body})$`, flags)
    const starts = trailing ? mergeSorted(seams, boundaryStarts(scan, `${LEADING_BOUNDARY}${body}`, flags)) : seams
    const skipsStartsInsideMatch = SEAM_SKIPS_STARTS_INSIDE_MATCH[patternClass]
    let acceptedEnd = -1
    for (const start of starts) {
      if (skipsStartsInsideMatch && start < acceptedEnd) continue
      sticky.lastIndex = start
      const match = sticky.exec(scan.shadow)
      if (match === null) continue
      let end = start + match[0].length
      if (trailing) {
        while (end > start && !boundaryOrSeam(scan, end)) end -= 1
        if (end === start || !whole.test(scan.shadow.slice(start, end))) continue
      }
      // A match touching no seam is one the joined pass already reports.
      if (!scan.seams.has(start) && !scan.seams.has(end)) continue
      const span = originalSpan(scan, start, end)
      if (span === undefined) continue
      found.push({ class: patternClass, ...span })
      acceptedEnd = end
    }
  }
  return found
}

/** Start indices of the pattern's non-overlapping matches in the shadow. */
function boundaryStarts(scan: Shadow, source: string, flags: string): number[] {
  const starts: number[] = []
  const pattern = new RegExp(source, `${flags}g`)
  let match: RegExpExecArray | null
  while ((match = pattern.exec(scan.shadow)) !== null) starts.push(match.index)
  return starts
}

function mergeSorted(a: readonly number[], b: readonly number[]): number[] {
  const merged: number[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    const next = j >= b.length || (i < a.length && a[i] <= b[j]) ? a[i++] : b[j++]
    if (merged[merged.length - 1] !== next) merged.push(next)
  }
  return merged
}

export function scanSecretLikeMaterial(value: string): SecretMatch[] {
  if (!value) return []
  const joined = normalizeForSecretScan(value, "drop")
  const separated = normalizeForSecretScan(value, "separate")
  const matches: SecretMatch[] = []
  let pemOffset = 0
  while (true) {
    const block = findPemBlock(joined.shadow, pemOffset)
    if (block === undefined) break
    const span = originalSpan(joined, block.start, block.end)
    if (span !== undefined) matches.push({ class: "pem_block", ...span })
    pemOffset = block.end
  }
  for (const [patternClass, source, flags] of SECRET_PATTERN_SOURCES)
    matches.push(...patternMatches(joined, patternClass, source, flags))
  // A format character between a word character and a secret hides the secret's leading or trailing
  // \b once dropped; the separated shadow keeps that boundary. A separated match is kept unless a joined
  // match already covers all of it: one that only overlaps (a token read through the next key) would
  // otherwise leave the rest of the secret unmasked. The split pass follows the same rule. Masking merges
  // the overlapping spans.
  keepUncovered(
    matches,
    SECRET_PATTERN_SOURCES.flatMap(([patternClass, source, flags]) =>
      patternMatches(separated, patternClass, source, flags),
    ),
  )
  keepUncovered(matches, seamMatches(joined))
  keepUncovered(matches, patternMatches(joined, "split_credential_assignment", SPLIT_CREDENTIAL_ASSIGNMENT_SOURCE, "i"))
  return matches.sort((a, b) => a.start - b.start || a.end - b.end)
}

export function containsSecretLikeMaterial(value: string): boolean {
  return scanSecretLikeMaterial(value).length > 0
}

export function redactSecretLikeMaterial(value: string): string {
  if (!value) return ""
  const matches = scanSecretLikeMaterial(value)
  if (matches.length === 0) return value
  const merged: Array<{ start: number; end: number }> = []
  for (const match of matches) {
    const last = merged[merged.length - 1]
    if (last !== undefined && match.start <= last.end) {
      last.end = Math.max(last.end, match.end)
    } else {
      merged.push({ start: match.start, end: match.end })
    }
  }
  let redacted = ""
  let cursor = 0
  for (const span of merged) {
    redacted += `${value.slice(cursor, span.start)}${maskSpan(value.slice(span.start, span.end))}`
    cursor = span.end
  }
  return `${redacted}${value.slice(cursor)}`
}

/** A key written as a string (`apiKey": "..."`) up to the opening quote of its quoted value, then that value. */
const QUOTED_KEY_QUOTED_VALUE = /^([^"'\r\n]*["']\s*[:=]\s*)(["'])[^\r\n]*\2$/

/**
 * A credential written as a quoted key and a quoted value (JSON, YAML) keeps its key, separator and quotes, and only
 * the value between the quotes is masked, so `{"apiKey":"v"}` stays readable JSON (`{"apiKey":"***"}`).
 */
function maskSpan(span: string): string {
  const quoted = QUOTED_KEY_QUOTED_VALUE.exec(span)
  if (quoted === null) return MASK
  const [, key, quote] = quoted
  return `${key}${quote}${MASK}${quote}`
}

function findPemBlock(value: string, from = 0): { readonly start: number; readonly end: number } | undefined {
  const begin = value.indexOf("-----BEGIN ", from)
  if (begin < 0) return undefined
  const labelEnd = value.indexOf("-----", begin + 11)
  if (labelEnd < 0 || labelEnd - (begin + 11) > 64) return undefined
  const label = value.slice(begin + 11, labelEnd)
  if (label.length === 0 || /[^A-Za-z0-9 ]/.test(label)) return undefined
  let endMarker = value.indexOf("-----END ", labelEnd + 5)
  while (endMarker >= 0) {
    const endLabelStart = endMarker + 9
    const endLabelEnd = value.indexOf("-----", endLabelStart)
    if (endLabelEnd >= 0 && value.slice(endLabelStart, endLabelEnd) === label) {
      return { start: begin, end: endLabelEnd + 5 }
    }
    endMarker = value.indexOf("-----END ", endLabelEnd >= 0 ? endLabelEnd + 5 : endLabelStart)
  }
  return undefined
}

/**
 * `scheme://user:pass@` and `scheme://user@` inside arbitrary text.
 *
 * The userinfo character class deliberately excludes `/` and `@` so the match
 * cannot run past an authority boundary and swallow a path segment.
 *
 * The scheme is matched backwards from each "://" instead of by a leading
 * `[a-z][a-z0-9+.-]*` (#14864): a regex scheme can start at every letter of a
 * long run and rescan the run each time, quadratic in the run's length. The
 * walk back stops at the previous match's end, as the global regex's resume
 * point did, and the scheme starts at the first letter of the run, which is the
 * leftmost start the regex would have tried, so the matches are the same.
 */
const URL_SCHEME_CHARACTER = /[a-z0-9+.-]/i
const URL_SCHEME_FIRST = /[a-z]/i
const URL_USERINFO_AFTER_SCHEME = /([^/@\s:]{1,256})(?::([^/@\s]{0,256}))?@/y

export function maskUrlUserinfo(value: string): string {
  let redacted = ""
  let cursor = 0
  let from = 0
  for (let separator = value.indexOf("://", from); separator >= 0; separator = value.indexOf("://", from)) {
    let start = separator
    while (start > cursor && URL_SCHEME_CHARACTER.test(value.charAt(start - 1))) start--
    while (start < separator && !URL_SCHEME_FIRST.test(value.charAt(start))) start++
    URL_USERINFO_AFTER_SCHEME.lastIndex = separator + 3
    const userinfo = start < separator ? URL_USERINFO_AFTER_SCHEME.exec(value) : null
    if (userinfo === null) {
      from = separator + 1
      continue
    }
    const scheme = value.slice(start, separator + 3)
    redacted += `${value.slice(cursor, start)}${scheme}${userinfo[2] === undefined ? MASK : `${MASK}:${MASK}`}@`
    cursor = URL_USERINFO_AFTER_SCHEME.lastIndex
    from = cursor
  }
  return `${redacted}${value.slice(cursor)}`
}

/**
 * scp-style `user@host:path` (no scheme), anchored on a word boundary so a
 * plain email address inside a sentence is not rewritten into a URL shape.
 */
const SCP_USERINFO = /(^|[\s'"(<])([^\s:/@]{1,256})@([^\s:/@]{1,256}):/g

/**
 * Mask credentials in a URL, or in free text containing URLs.
 *
 * Both halves of a `user:password` pair are masked: the username of a token
 * pair is often the secret itself (`x-access-token:<token>` is the inverse of
 * `<token>:x-oauth-basic`), and a bare username still leaks account identity.
 * URLs without userinfo - `file://`, plain `https://` and local paths - are
 * returned unchanged.
 */
export function redactUrl(value: string): string {
  if (!value) return ""
  const withUrlCredentials = value.includes("://") ? maskUrlUserinfo(value) : value
  const withScpCredentials = withUrlCredentials.includes("@")
    ? withUrlCredentials.replace(
        SCP_USERINFO,
        (_match, prefix: string, _user: string, host: string) => `${prefix}${MASK}@${host}:`,
      )
    : withUrlCredentials
  return redactSecretLikeMaterial(withScpCredentials)
}
