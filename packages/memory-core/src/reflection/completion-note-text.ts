import { posix } from "node:path"

/** The note a link into the repository leads to: `target` is its repository path as the link spells it. */
type ResolveLink = (target: string, wiki: boolean) => string

/** Names the note of every link into the repository through `resolve`; label, anchor and syntax stay as written. */
function withResolvedLinks(from: string, text: string, resolve: ResolveLink): string {
  const note = (raw: string, wiki: boolean): string | undefined => {
    const target = raw.trim()
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || posix.isAbsolute(target)) return undefined
    const path = wiki ? posix.normalize(target) : posix.join(posix.dirname(from), target)
    return path === ".." || path.startsWith("../") ? undefined : resolve(path, wiki)
  }
  return text
    .replace(/\[\[([^\]|#\n]*)([^\]\n]*)\]\]/g, (whole, raw: string, rest: string) => {
      const path = note(raw, true)
      return path === undefined ? whole : `[[${path}${rest}]]`
    })
    .replace(/(?<!!)(\[[^\]\n]*\]\()(<[^>#\n]*|[^)\s#]*)/g, (whole, open: string, raw: string) => {
      const angle = raw.startsWith("<") ? "<" : ""
      const path = note(raw.slice(angle.length), false)
      return path === undefined ? whole : `${open}${angle}${path}`
    })
}

/**
 * The lines of a note body as a dream has to keep them: every line that is not blank, as written, without its outer
 * whitespace and, outside code, with a run of whitespace as one space. Bullet signs, numbers, case, link labels,
 * rules and code all count. A link into the repository counts by the note it leads to, which `resolve` names, so
 * that following a note the run moved is no change. `from` is the path the note's relative links were written from.
 */
export function noteLines(from: string, body: string, resolve: ResolveLink): string[] {
  const lines: string[] = []
  let fence: string | undefined
  for (const raw of body.split(/\r?\n/)) {
    let line = raw.trim()
    const [, marker, info = ""] = /^(`{3,}|~{3,})(.*)$/.exec(line) ?? []
    if (fence !== undefined) {
      if (marker?.startsWith(fence) && !info.trim()) fence = undefined
      // A backtick fence has no backtick after its marker: such a line is inline code.
    } else if (marker !== undefined && !(marker.startsWith("`") && info.includes("`"))) fence = marker
    else {
      let prose = ""
      let last = 0
      for (const span of line.matchAll(/(`+)[^`]*?\1/g)) {
        prose += withResolvedLinks(from, line.slice(last, span.index).replace(/\s+/g, " "), resolve) + span[0]
        last = span.index + span[0].length
      }
      line = prose + withResolvedLinks(from, line.slice(last).replace(/\s+/g, " "), resolve)
    }
    if (line) lines.push(line)
  }
  return lines
}
