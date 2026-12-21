const INJECTED_BLOCK = /<(omo-[a-z0-9-]+-(?:pointer|mode)|ultrawork-mode|omo-ultrawork-reminder)>[\s\S]*?<\/\1>/gi
const INLINE_CODE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g
// A message relayed from another session opens with a sender header: a bracketed tag such as `[REPORT]` or
// `[a -> b]`, or `Name (id), recipient:` / `Name (id) to recipient:`. Everything in it is someone else's text, so none of it is a request.
// The arrow form is a leading header naming one sender (optionally relayed "via" others) and any recipient list
// ("[lead via coordinator -> lane, PR#1]", "[lane -> coordinator + ledger-lane]"): a stricter `name -> name` shape let
// such relays arm sessions (#10822). A bracketed prose arrow ("[step 1 -> step 2]") names no sender and is not a header.
const RELAY_HEADER =
  /^\s*(?:\[(?:[A-Z][A-Z0-9_-]{2,}|[\w.:@#-]+(?: via [\w.:@#-]+)* -> [\w.:@#-]+[^\]\n]{0,160})\]|[A-Z][\w.-]{0,30} \([^()\s]{1,40}\)(?:, | to )[\w.-]{1,40}:)/
const BLOCK_QUOTE_LINE = /^ {0,3}>[^\n]*/gm
const DOUBLE_QUOTED = /"[^"\n]*"|\u201C[^\u201D\n]*\u201D/g
// A single-quoted span opens after a non-word character and closes before one, so the apostrophes in
// "don't" or "it's" never pair up; a quoted test or file name ('omo-senpi ultrawork ...') is a mention.
const SINGLE_QUOTED = /(?<![\w'])'[^'\n]{1,200}'(?![\w])|\u2018[^\u2019\n]{1,200}\u2019/g
const URL_SPAN = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi
// A skill named only to forbid it ("Do not load mass-ulw or ulw-research") is not a request: the
// negated verb's objects are masked up to the next sentence or clause break. A comma does not end
// the clause, so a comma-separated list of prohibitions stays masked; `but`, `then`, `instead`, `however` or a dash
// does, because what follows is the request ("Do not use tmux, but ulw the fix").
const NEGATED_INVOCATION =
  /\b(?:do\s+not|don['\u2019]t|dont|never)\s+(?:load|use|run|invoke|start|trigger|arm|enable)\b[^.;:!?\n]*?(?=[.;:!?\n]|\s(?:but|then|instead|however)\b|\s[\u2014\u2013-]\s|$)/gi

// Advice that forbids the mode without a "do not use" verb ("avoid ulw", "no ultrawork", "skip ulw-loop",
// "don't ulw this", "not an ulw task", "instead of ulw", a pasted rule list) is not a request either (#14389, #9746). Only the keyword list the prohibition
// names is masked: "ulw or mass-ulw", "ulw, ulw-loop and ultrawork". A comma that is not part of such a list ends it,
// so "No ulw-loop, just ulw this" and "avoid regressions, ulw the fix" still arm.
// The ulw skill words a keyword may chain into (`ulw-loop`, `ulw-plan-engineering`); one list feeds both the
// prohibition mask and `NOT_INTO_IDENTIFIER`, so a new ulw skill is added in exactly one place.
const ULW_SKILL_WORDS = String.raw`(?:loop|plan-engineering|plan|research|execute|mass)`
const PROHIBITED_ITEM = String.raw`(?:mass[-\s]?)?(?:ultrawork|ulw)(?:[-_]${ULW_SKILL_WORDS})?\b`
const PROHIBITED_KEYWORD = new RegExp(
  String.raw`\b(?:avoid(?:ing)?|skip(?:ping)?|without|instead\s+of|no|not|never|do\s+not|don['\u2019]t|dont)\s+(?:(?:using|use\s+of|the|an?)\s+)?` +
    String.raw`${PROHIBITED_ITEM}(?:(?:\s*,\s*${PROHIBITED_ITEM})*\s*,?\s*(?:or|and|nor|\/)\s*${PROHIBITED_ITEM})?`,
  "gi",
)

// A keyword glued to a preceding identifier segment (`mass-ulw`, `senpi-ulw-loop`, `.omo/ulw/`, `v1.ulw`)
// names something else; so does one that opens a path (`ulw-execute/ledger.jsonl`).
export const NOT_AFTER_IDENTIFIER = String.raw`(?<![A-Za-z0-9][-_.]|[/\\])`
export const NOT_BEFORE_PATH = String.raw`(?![-_.]?[A-Za-z0-9]*[/\\])`
// The keyword or skill name must end its own word: not continue into a longer identifier or file name
// (`ulw-plan-refactor`, `ulw-plan.md`). A chained skill word may follow if it, too, ends there
// (`mass ulw-loop`, `ulw-plan-engineering`, `ulw-mass`), so `mass-ulw-loop-runner` is still an identifier.
const SEGMENT_END = String.raw`(?![-_.]?[A-Za-z0-9])`
export const NOT_INTO_IDENTIFIER = String.raw`(?![-_](?!${ULW_SKILL_WORDS}${SEGMENT_END})[A-Za-z0-9]|\.[A-Za-z0-9])`

// Preserve offsets for the ultrawork /skill: argument check. Non-whitespace masking also prevents
// a skill name from being fabricated across removed text, such as "ulw `not a request` loop".
function mask(region: string): string {
  return region.replace(/[^\r\n]/g, "\0")
}

export function stripQuotedSpans(text: string): string {
  if (RELAY_HEADER.test(text)) return mask(text)
  let visible = text.replace(INJECTED_BLOCK, mask)
  const fenceStart = /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/gm
  while (true) {
    const opening = fenceStart.exec(visible)
    if (opening === null) break
    const fence = opening[1]
    const fenceEnd = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*\\r?$`, "gm")
    fenceEnd.lastIndex = fenceStart.lastIndex
    const closing = fenceEnd.exec(visible)
    const end = closing === null ? visible.length : fenceEnd.lastIndex
    visible = visible.slice(0, opening.index) + mask(visible.slice(opening.index, end)) + visible.slice(end)
    fenceStart.lastIndex = end
  }
  return visible
    .replace(INLINE_CODE, mask)
    .replace(BLOCK_QUOTE_LINE, mask)
    .replace(DOUBLE_QUOTED, mask)
    .replace(SINGLE_QUOTED, mask)
    .replace(URL_SPAN, mask)
}

export function maskNegatedInvocations(text: string): string {
  return text.replace(NEGATED_INVOCATION, mask).replace(PROHIBITED_KEYWORD, mask)
}

export function stripQuotedRegions(text: string): string {
  return maskNegatedInvocations(stripQuotedSpans(text))
}
