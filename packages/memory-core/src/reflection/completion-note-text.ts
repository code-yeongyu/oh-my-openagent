import { posix } from "node:path"

/** Structural Markdown alone is not an instruction. Keep even one character of actual text. */
export function prose(line: string): string {
  if (/^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|={2,}|>+|`{3,}|~{3,})$/.test(line)) return ""
  const text = line.replace(/^(?:[-+*]|\d+[.)])(?:\s+|$)/, "")
  return /^(?:#{1,6}|\[\s*\])$/.test(text) ? "" : text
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

export function bodyLines(path: string, body: string, soul = false): string[] {
  const lines: string[] = []
  for (const raw of body.split(/\r?\n/)) {
    const line = prose(raw.trim())
    if (!line) continue
    const words = /^#{1,6}\s/.test(line) ? line.replace(/^#+\s+/, "").replace(/\s+#+$/, "") : line
    const text = (words.includes("[") ? replaceLocalLinks(path, words, (_, label) => label) : words)
      .replace(/\s+/g, " ")
      .trim()
    if (!text && !soul) continue
    if (!text.includes("//") && !/mailto:/i.test(text)) {
      lines.push(text.toLowerCase())
      continue
    }
    // URL paths can be case-sensitive even when the surrounding prose is equivalent.
    const normalized = text
      .split(/((?:[a-z][a-z0-9+.-]*:)?\/\/[^\s)]+|mailto:[^\s)]+)/i)
      .map((part, i) => (i % 2 ? part : part.toLowerCase()))
      .join("")
    lines.push(normalized)
  }
  return lines
}
