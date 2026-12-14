// Recall excerpts: the body window a candidate shows. Building one collapses the whole body's
// whitespace, so selection builds them only for the candidates it returns.

/** Excerpt window length. Internal, deliberately not a config knob. */
const EXCERPT_CHARS = 200

/**
 * Excerpt is a body region centered on the first query-term match, or the body head when no query
 * term matches the body. Each list of fallback terms is searched only when no earlier list matches.
 * Whitespace is collapsed to single spaces and the result never exceeds EXCERPT_CHARS.
 *
 * The first match alone is not always the passage that answers the query: a generic word early in
 * the body ("Orchard history: ...") can hide a later sentence that holds several planned words and
 * the caveat they qualify. The window therefore also considers starting at every later occurrence
 * and keeps the passage holding the most distinct terms whole, starting at the earliest term of
 * the tightest such span, so the sentence and its caveat fit instead of stopping at the first word. Coverage
 * strictly higher than the first-match window wins; on equal coverage that first-match window is
 * returned byte-for-byte, and when it already holds every matched term the body is not scanned
 * again, so a body without the hiding shape reads exactly as it did before.
 *
 * The sweep keeps one cursor per term instead of a list of every hit: cost is bounded by the body
 * length times the term count, and a body that repeats a term a million times costs no extra
 * memory. Case folding preserves UTF-16 length, so a search offset always addresses the same slice
 * of the original text, and every slice boundary is moved inward rather than split a surrogate pair.
 */
export function buildExcerpt(
  body: string,
  terms: readonly string[],
  ...fallbackTerms: readonly (readonly string[])[]
): string {
  const normalized = body.replace(/\s+/g, " ").trim()
  if (normalized === "") return ""

  const lowered = foldCasePreservingLength(normalized)
  const matched = firstMatchingGroup(lowered, [terms, ...fallbackTerms])
  if (matched === undefined) return sliceText(normalized, 0, EXCERPT_CHARS)

  const baseline = windowAround(matched.index, matched.length, normalized.length)
  const baselineChoice = windowChoice(
    matched.terms,
    baseline.start,
    baseline.end,
    lowered,
    matched.terms.map((term) => term.first),
  )
  if (baselineChoice.coverage === matched.terms.length) return sliceText(normalized, baseline.start, baseline.end)

  let improved = false
  let bestCoverage = baselineChoice.coverage
  let bestSpanStart = -1
  let bestSpanEnd = -1
  // A candidate start past `lastStart` is the same body-end window every time; evaluate it once.
  const lastStart = Math.max(0, normalized.length - EXCERPT_CHARS)
  const next = matched.terms.map((term) => term.first)
  for (;;) {
    let start = Number.POSITIVE_INFINITY
    for (const occurrence of next) if (occurrence >= 0 && occurrence < start) start = occurrence
    if (start === Number.POSITIVE_INFINITY || start > lastStart) break
    const end = start + EXCERPT_CHARS
    let coverage = 0
    let spanStart = Number.POSITIVE_INFINITY
    let spanEnd = -1
    for (const [index, term] of matched.terms.entries()) {
      const position = next[index] ?? -1
      const occurrence = position < start ? lowered.indexOf(term.needle, start) : position
      if (occurrence < start || occurrence + term.needle.length > end) continue
      coverage += 1
      if (occurrence < spanStart) spanStart = occurrence
      if (occurrence + term.needle.length > spanEnd) spanEnd = occurrence + term.needle.length
    }
    if (coverage > baselineChoice.coverage) {
      const candidateSpan = spanEnd - spanStart
      const bestSpan = bestSpanEnd - bestSpanStart
      if (
        !improved ||
        coverage > bestCoverage ||
        (coverage === bestCoverage &&
          (candidateSpan < bestSpan || (candidateSpan === bestSpan && spanStart < bestSpanStart)))
      ) {
        bestCoverage = coverage
        bestSpanStart = spanStart
        bestSpanEnd = spanEnd
        improved = true
      }
    }
    matched.terms.forEach((term, index) => {
      if (next[index] === start) next[index] = lowered.indexOf(term.needle, start + 1)
    })
  }
  if (lastStart > 0) {
    const tail = windowChoice(
      matched.terms,
      lastStart,
      normalized.length,
      lowered,
      matched.terms.map((term) => lowered.indexOf(term.needle, lastStart)),
    )
    if (tail.coverage > baselineChoice.coverage) {
      const candidateSpan = tail.spanEnd - tail.spanStart
      const bestSpan = bestSpanEnd - bestSpanStart
      if (
        !improved ||
        tail.coverage > bestCoverage ||
        (tail.coverage === bestCoverage &&
          (candidateSpan < bestSpan || (candidateSpan === bestSpan && tail.spanStart < bestSpanStart)))
      ) {
        bestSpanStart = tail.spanStart
        improved = true
      }
    }
  }
  if (!improved) return sliceText(normalized, baseline.start, baseline.end)
  return sliceText(normalized, bestSpanStart, Math.min(normalized.length, bestSpanStart + EXCERPT_CHARS))
}

interface TermMatch {
  readonly needle: string
  /** First occurrence at or after zero; always inside the body for a matched term. */
  readonly first: number
}

interface FirstMatch {
  readonly terms: readonly TermMatch[]
  readonly index: number
  readonly length: number
}

interface WindowChoice {
  /** Distinct terms the window holds whole. */
  readonly coverage: number
  /** Start and end (exclusive) of the earliest-to-latest covered term; meaningless when coverage is 0. */
  readonly spanStart: number
  readonly spanEnd: number
}

/**
 * The first occurrence of every non-empty term in the first list that matches the body, plus that
 * list's earliest match. Later lists stay unsearched, which keeps a query's own words ahead of the
 * added terms a widened search passes as fallbacks.
 */
function firstMatchingGroup(lowered: string, groups: readonly (readonly string[])[]): FirstMatch | undefined {
  for (const group of groups) {
    const seen = new Set<string>()
    const terms: TermMatch[] = []
    let index = -1
    let length = 0
    for (const term of group) {
      const needle = foldCasePreservingLength(term.replace(/\s+/g, " ").trim())
      if (needle === "" || seen.has(needle)) continue
      seen.add(needle)
      const first = lowered.indexOf(needle)
      if (first < 0) continue
      terms.push({ needle, first })
      if (index < 0 || first < index) {
        index = first
        length = needle.length
      }
    }
    if (terms.length > 0) return { terms, index, length }
  }
  return undefined
}

/** The current excerpt window: centered on the earliest match and clamped inside the body. */
function windowAround(index: number, length: number, size: number): { start: number; end: number } {
  const start = Math.max(0, index - Math.floor((EXCERPT_CHARS - length) / 2))
  const end = Math.min(size, start + EXCERPT_CHARS)
  return { start: Math.max(0, end - EXCERPT_CHARS), end }
}

/**
 * Distinct terms the window holds WHOLE and the span they occupy. A word the window cuts off does
 * not count: the excerpt would show a fragment, not the term the planner matched. `positions` holds
 * each term's first occurrence at or after `start`; an earlier position is re-searched from `start`.
 */
function windowChoice(
  terms: readonly TermMatch[],
  start: number,
  end: number,
  lowered: string,
  positions: readonly number[],
): WindowChoice {
  let coverage = 0
  let spanStart = Number.POSITIVE_INFINITY
  let spanEnd = -1
  for (const [index, term] of terms.entries()) {
    const position = positions[index] ?? -1
    const occurrence = position < start ? lowered.indexOf(term.needle, start) : position
    if (occurrence < start || occurrence + term.needle.length > end) continue
    coverage += 1
    if (occurrence < spanStart) spanStart = occurrence
    if (occurrence + term.needle.length > spanEnd) spanEnd = occurrence + term.needle.length
  }
  return { coverage, spanStart, spanEnd }
}

/** Length-preserving lowercasing. Native lowercasing keeps offsets whenever it keeps the length;
 * the rare character whose fold changes UTF-16 length is folded one code point at a time and keeps
 * its original form when the fold would shift every later offset. */
function foldCasePreservingLength(text: string): string {
  const lowered = text.toLowerCase()
  if (lowered.length === text.length) return lowered
  let folded = ""
  for (const character of text) {
    const lower = character.toLowerCase()
    folded += lower.length === character.length ? lower : character
  }
  return folded
}

/** A slice that never splits a surrogate pair; a boundary inside one moves inward by one unit. */
function sliceText(text: string, start: number, end: number): string {
  let from = start
  let to = Math.min(end, text.length)
  if (from > 0 && from < to && isLowSurrogate(text.charCodeAt(from)) && isHighSurrogate(text.charCodeAt(from - 1)))
    from += 1
  if (to > from && to < text.length && isHighSurrogate(text.charCodeAt(to - 1)) && isLowSurrogate(text.charCodeAt(to)))
    to -= 1
  return text.slice(from, to).trim()
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}
