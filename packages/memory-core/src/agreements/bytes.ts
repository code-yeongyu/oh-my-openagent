import { isUtf8 } from "node:buffer"

// A lone surrogate cannot occur in decoded UTF-8. Carry each opaque physical
// line through string-based unions and the JSON recovery file without decoding it.
const opaque = "\udc00"

export function decodeLedgerBytes(bytes: Buffer): string {
  if (isUtf8(bytes)) return bytes.toString()
  const lines: string[] = []
  let start = 0
  while (start <= bytes.length) {
    const end = bytes.indexOf(10, start)
    const line = bytes.subarray(start, end < 0 ? bytes.length : end)
    lines.push(isUtf8(line) ? line.toString() : opaque + line.toString("base64"))
    if (end < 0) break
    start = end + 1
  }
  return lines.join("\n")
}

export function encodeLedgerBytes(text: string): Buffer {
  if (!text.includes(opaque)) return Buffer.from(text)
  const out: Buffer[] = []
  for (const line of text.split("\n")) {
    if (out.length) out.push(Buffer.from("\n"))
    out.push(line.startsWith(opaque) ? Buffer.from(line.slice(1), "base64") : Buffer.from(line))
  }
  return Buffer.concat(out)
}
