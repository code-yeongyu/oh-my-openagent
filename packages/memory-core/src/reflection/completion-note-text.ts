import { posix } from "node:path"

/** Structural Markdown alone is not an instruction. Keep even one character of actual text. */
export function prose(line: string): string {
  if (/^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|={2,}|>+|`{3,}|~{3,})$/.test(line)) return ""
  const text = line.replace(/^(?:[-+*]|\d+[.)])(?:\s+|$)/, "")
  return /^(?:#{1,6}|\[\s*\])$/.test(text) ? "" : text
}

/**
 * The trimmed lines of a note body. A line inside a fence, or in an indented block after a blank line, is code: it is
 * quoted example text, so it is compared as written and nothing in it is a link (`[[ $TARGET != production ]]`).
 */
export function* markdownLines(body: string): Generator<{ readonly text: string; readonly code: boolean }> {
  let fence: string | undefined
  let blank = true
  let block = false
  for (const raw of body.split(/\r?\n/)) {
    const text = raw.trim()
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw)
    if (fence !== undefined) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined
      else yield { text, code: true }
    } else if (marker?.[1] !== undefined) fence = marker[1]
    else {
      block = (blank || block) && text !== "" && /^(?: {4}|\t)/.test(raw) && prose(text) === text
      yield { text, code: block }
    }
    blank = text === ""
  }
}

/** Both hollow-note detection and line comparison must agree on which links point inside memory. */
export function replaceLocalLinks(
  path: string,
  text: string,
  visit: (target: string, label: string, wiki: boolean) => string,
): string {
  function local(raw: string, wiki: boolean): string | undefined {
    const target = raw.split("#", 1)[0]?.trim()
    if (!target) return path
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || posix.isAbsolute(target)) return undefined
    const resolved = wiki ? posix.normalize(target) : posix.join(posix.dirname(path), target)
    return resolved === ".." || resolved.startsWith("../") ? undefined : resolved
  }
  return text
    .replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]*))?\]\]/g, (whole, raw: string, label = "") => {
      const target = local(raw, true)
      return target === undefined ? whole : visit(target, label, true)
    })
    .replace(/(?<!!)\[([^\]\n]*)\]\((<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g, (whole, label: string, raw: string) => {
      const target = local(raw.replace(/^<|>$/g, ""), false)
      return target === undefined ? whole : visit(target, label, false)
    })
}

/** Prose outside inline code: a local link counts as its label, and case is ignored except in URLs. */
function plain(path: string, words: string): string {
  const text = words.includes("[") ? replaceLocalLinks(path, words, (_, label) => label) : words
  if (!text.includes("//") && !/mailto:/i.test(text)) return text.toLowerCase()
  // URL paths can be case-sensitive even when the surrounding prose is equivalent.
  return text
    .split(/((?:[a-z][a-z0-9+.-]*:)?\/\/[^\s)]+|mailto:[^\s)]+)/i)
    .map((part, i) => (i % 2 ? part : part.toLowerCase()))
    .join("")
}

export function bodyLines(path: string, body: string, soul = false): string[] {
  const lines: string[] = []
  for (const { text: raw, code } of markdownLines(body)) {
    const line = code ? raw : prose(raw)
    if (!line) continue
    if (code) {
      lines.push(line)
      continue
    }
    const words = /^#{1,6}\s/.test(line) ? line.replace(/^#+\s+/, "").replace(/\s+#+$/, "") : line
    let text = ""
    let last = 0
    for (const span of words.matchAll(/(`+)[^`]*?\1/g)) {
      text += plain(path, words.slice(last, span.index)) + span[0]
      last = span.index + span[0].length
    }
    text = (text + plain(path, words.slice(last))).replace(/\s+/g, " ").trim()
    if (text || soul) lines.push(text)
  }
  return lines
}
