// Tiny JSONC parser: comments and trailing commas, strings-aware.
// Throws on malformed input so callers can skip one bad layer file
// without failing the whole config load.

export function parseJsonc(text: string): unknown {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  return JSON.parse(stripTrailingCommas(stripComments(withoutBom))) as unknown
}

export interface TopLevelKeySpan {
  valueStart: number
  valueEnd: number
}

// Skip whitespace and JSONC comments starting at `start`. Used by the span
// scanners below so keys and values hidden behind comments are still found.
export function skipJsoncWhitespaceAndComments(text: string, start: number): number {
  let i = start
  for (;;) {
    const ch = text[i] ?? ""
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\ufeff") {
      i += 1
      continue
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      if (end === -1) throw new Error("unterminated block comment in JSONC")
      i = end + 2
      continue
    }
    return i
  }
}

function readJsoncStringEnd(text: string, startQuote: number): number {
  let escaped = false
  for (let i = startQuote + 1; i < text.length; i += 1) {
    const ch = text[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === "\\") {
      escaped = true
      continue
    }
    if (ch === '"') return i + 1
  }
  return text.length
}

// End index (exclusive) of the JSON value whose first char is at or after
// `start` (leading whitespace and comments are skipped). Strings and
// comments are skipped while scanning containers, so braces inside them
// do not affect nesting.
export function scanJsoncValueEnd(text: string, start: number): number {
  const first = skipJsoncWhitespaceAndComments(text, start)
  const ch = text[first] ?? ""
  if (ch === '"') return readJsoncStringEnd(text, first)
  if (ch === "{" || ch === "[") {
    let depth = 0
    let i = first
    while (i < text.length) {
      const c = text[i]!
      if (c === '"') {
        i = readJsoncStringEnd(text, i)
        continue
      }
      if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        i = skipJsoncWhitespaceAndComments(text, i)
        continue
      }
      if (c === "{" || c === "[") depth += 1
      else if (c === "}" || c === "]") {
        depth -= 1
        if (depth === 0) return i + 1
      }
      i += 1
    }
    return text.length
  }
  let i = first
  while (i < text.length) {
    const c = text[i]!
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "}" || c === "]") break
    if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) break
    i += 1
  }
  return i
}

// Index of the opening brace of the top-level object, or -1 when the first
// non-whitespace, non-comment character is not "{".
export function findTopLevelObjectBrace(text: string): number {
  const first = skipJsoncWhitespaceAndComments(text, 0)
  return text[first] === "{" ? first : -1
}

// Find a top-level (depth 1) "key" and return the span of its value:
// text.slice(valueStart, valueEnd) is exactly the value token (object,
// array, string, or literal), with no surrounding whitespace. Nested keys
// with the same name, and key-like text inside strings and comments, are
// ignored. Returns undefined when the key is absent at the top level.
export function locateTopLevelKeySpan(text: string, key: string): TopLevelKeySpan | undefined {
  let depth = 0
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      i = skipJsoncWhitespaceAndComments(text, i)
      continue
    }
    if (ch === '"') {
      const strEnd = readJsoncStringEnd(text, i)
      if (depth === 1) {
        let decoded: unknown
        try {
          decoded = JSON.parse(text.slice(i, strEnd)) as unknown
        } catch {
          decoded = undefined
        }
        if (decoded === key) {
          const colon = skipJsoncWhitespaceAndComments(text, strEnd)
          if (text[colon] === ":") {
            const valueStart = skipJsoncWhitespaceAndComments(text, colon + 1)
            return { valueStart, valueEnd: scanJsoncValueEnd(text, valueStart) }
          }
        }
      }
      i = strEnd
      continue
    }
    if (ch === "{" || ch === "[") depth += 1
    else if (ch === "}" || ch === "]") {
      depth -= 1
      if (depth === 0) return undefined
    }
    i += 1
  }
  return undefined
}

function stripComments(text: string): string {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const next = text[i + 1] ?? ""
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
      continue
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2)
      if (end === -1) throw new Error("unterminated block comment in JSONC")
      i = end + 1
      out += " "
      continue
    }
    out += ch
  }
  return out
}

function stripTrailingCommas(text: string): string {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ",") {
      let j = i + 1
      while (j < text.length && (text[j] === " " || text[j] === "\t" || text[j] === "\n" || text[j] === "\r")) j++
      const next = text[j] ?? ""
      if (next === "}" || next === "]") continue
    }
    out += ch
  }
  return out
}
