import { posix } from "node:path"

const wide =
  /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u

export function protectedLine(path: string, line: string, deleted: boolean): boolean {
  const personal = path.startsWith("system/") || path.startsWith("people/")
  if (!personal && !(deleted && path.startsWith("reference/"))) return false
  // Short instructions count on cards and in system notes. Keep the longer floor for numeric fragments.
  const minimum = personal && /\p{Letter}/u.test(line) ? 6 : 12
  let width = 0
  for (const char of line) {
    if (/\p{Mark}/u.test(char)) continue
    width += wide.test(char) ? 2 : 1
    if (width >= minimum) return true
  }
  return false
}

/** Keep sentence headings as prose, ignoring ordinary section titles. */
export function prose(line: string): string {
  if (!/^#{1,6}(?:\s|$)/.test(line)) return line
  const title = line.replace(/^#+\s*/, "").replace(/\s+#+$/, "")
  return /[.!?。！？]$|(?:다|요|마)$/u.test(title) ? title : ""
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
    const line = soul ? raw.trim() : prose(raw.trim())
    if (!line) continue
    const text = replaceLocalLinks(path, line.replace(/^(?:[-+*]|\d+[.)])\s+/, ""), (_, label) => label)
      .replace(/\s+/g, " ")
      .trim()
    // URL paths can be case-sensitive even when the surrounding prose is equivalent.
    const normalized = text
      .split(/((?:[a-z][a-z0-9+.-]*:)?\/\/[^\s)]+|mailto:[^\s)]+)/i)
      .map((part, i) => (i % 2 ? part : part.toLowerCase()))
      .join("")
    if (soul || normalized) lines.push(normalized)
  }
  return lines
}
