import { createHash } from "node:crypto"
import { plainText } from "../display-text"
import { parseExpiryInstant } from "../memfs/expiry"
import { AGREEMENT_TEXT_MAX_CHARS } from "./types"

export interface RowFields {
  readonly text: string
  /** Who said it, if it wasn't the owner. Such a rule never meets the owner's rule with the same words. */
  readonly from?: string
  readonly about?: string
  readonly except?: readonly string[]
  readonly until?: string
}

/** One id, one key: no space or bracket, and no two ids that look the same afterwards. */
function speakerKey(id: string): string {
  const key = encodeURIComponent(id.toWellFormed()).replace(/[()]/gu, (c) => "%" + c.charCodeAt(0).toString(16))
  return key.length <= 48 ? key : key.slice(0, 31) + "~" + createHash("sha256").update(id).digest("hex").slice(0, 16)
}

/** A name is only for reading. The id behind it decides whose rule it is. */
export function speakerName(sender: { id: string; label?: string }): string {
  const id = speakerKey(sender.id)
  const name = sender.label?.trim()
  return name && name !== id ? `${Array.from(name).slice(0, 60).join("")} (${id})` : id
}

export function speakerId(from: string): string {
  return /\(([^()]+)\)$/u.exec(from)?.[1] ?? from
}

// Match escaped pairs first so a literal backslash followed by n stays literal.
function escapeInvisible(literal: string): string {
  return literal.replace(/\\.|[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\ufff9-\ufffb\u2028\u2029]/gu, (part) => {
    if (part.startsWith("\\") && !/^\\[bfnrt]$/.test(part)) return part
    const value: string = part.startsWith("\\") ? JSON.parse('"' + part + '"') : part
    return value
      .split("")
      .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
      .join("")
  })
}

function quoted(value: string): string {
  return escapeInvisible(JSON.stringify(value)).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")
}

function bounded(value: string, limit: number): boolean {
  return typeof value === "string" && value.trim().length > 0 && Array.from(value).length <= limit
}

function validEnd(value: string): boolean {
  return parseExpiryInstant(value) !== undefined
}

export function encode(fields: RowFields): string {
  const row = canonical(fields)
  // Reject ambiguous input rather than silently hiding one of the supplied fields.
  if (decode(row).text !== fields.text) throw new TypeError("agreement text conflicts with the rule suffix")
  return row
}

export function validateNewText(text: string): void {
  if (!bounded(text, AGREEMENT_TEXT_MAX_CHARS)) throw new TypeError("Agreement text must have 1 to 240 characters.")
  if (/<!--|-->/.test(text)) throw new TypeError("Agreement text cannot contain HTML comment markers.")
  if (text.trim() !== text || /[\r\n\u2028\u2029]/u.test(text))
    throw new TypeError("agreement text must fit on one line")
}

function canonical({ text, from, about, except, until }: RowFields): string {
  validateNewText(text)
  const parts = [text]
  if (from !== undefined) {
    if (!bounded(from, 120)) throw new TypeError("invalid agreement speaker")
    parts.push(`[from ${quoted(from)}]`)
  }
  if (about !== undefined) {
    if (!bounded(about, 120)) throw new TypeError("invalid agreement about")
    parts.push(`[about ${quoted(about)}]`)
  }
  if (except !== undefined) {
    if (!Array.isArray(except) || except.length > 3 || !except.every((part) => bounded(part, 80)))
      throw new TypeError("invalid agreement except")
    if (except.length) parts.push(`[except ${except.map(quoted).join(" ")}]`)
  }
  if (until !== undefined && until !== "standing") {
    if (!validEnd(until)) throw new TypeError("invalid agreement until")
    parts.push(`[until ${until}]`)
  }
  return parts.join(" ")
}

// Read the entire trailing group, including noncanonical separators and ordering.
// A valid last part must not turn a malformed group into a different rule.
const PART = /\s+\[(from(?=\s+")|about|except|until)\b((?:[^"\]]|"(?:[^"\\]|\\.)*")*)\]/gu
const FINAL_PUNCTUATION = /[.!?．！？。]+$/u
const STRING = /"(?:[^"\\]|\\.)*"/gu

export function decode(rowText: string): RowFields {
  return parseFields(rowText, false)
}

// A later writer may have seen only a released copy, with no knowledge of the fields.
export function withCreationFields(current: string, wording: string): string | undefined {
  if (wording === current) return current
  const suffix = current.slice(decode(current).text.length)
  const words = decode(wording).text
  const bare = words.replace(FINAL_PUNCTUATION, "")
  const text = suffix && bare.endsWith(suffix) ? bare.slice(0, -suffix.length) : words
  const result = text + suffix
  return decode(result).text === text ? result : undefined
}

/** Every entry cleans what it gets, some of it twice. Repeating until nothing changes gives all of them one meaning. */
export function canonicalInput(text: string): string {
  const clean = cleanOnce(text)
  return clean === text ? text : canonicalInput(clean)
}

const QUOTED_OR_SPACE = /"(?:[^"\\]|\\.)*"|“[^”]*”|`[^`]*`|\s+/gu

// Accept the actual characters at entry, but only inside otherwise canonical fields.
function cleanOnce(text: string): string {
  const candidate = text.trim().replace(FINAL_PUNCTUATION, "")
  const fields = parseFields(candidate, true)
  const structured = fields.text !== candidate
  const base = plainText(structured ? fields.text : text)
    .replace(/[\t\n]/g, " ")
    .trim()
  if (structured) return encode({ ...fields, text: base })
  // Whitespace repair could turn a malformed suffix into a different rule.
  if (candidate.endsWith("]") && /\s\[(?:from|about|except|until)\b/u.test(candidate)) return base
  return base.replace(QUOTED_OR_SPACE, (part) => (part.trim() ? part : " "))
}

function parseFields(rowText: string, input: boolean): RowFields {
  const plain = { text: rowText }
  if (!rowText.endsWith("]")) return plain
  let fields: RowFields = plain
  let previous = 0
  for (const part of rowText.matchAll(PART)) {
    if (part.index !== previous) fields = { text: rowText.slice(0, part.index) }
    previous = part.index + part[0].length
    const raw = part[2] ?? ""
    try {
      if (part[1] === "until") fields = { ...fields, until: raw.trim() }
      else {
        const values = Array.from(raw.matchAll(STRING), ([literal]): string =>
          JSON.parse(input ? escapeInvisible(literal) : literal),
        )
        fields = part[1] === "except" ? { ...fields, except: values } : { ...fields, [part[1] ?? ""]: values[0] ?? "" }
      }
    } catch {
      fields = plain
    }
  }
  if (previous !== rowText.length || fields === plain) return plain
  try {
    const candidate = input ? fields.text + rowText.slice(fields.text.length).replace(STRING, escapeInvisible) : rowText
    return canonical(fields) === candidate ? fields : plain
  } catch {
    return plain
  }
}

export function endInstant(row: RowFields & { literal?: true }): number | undefined {
  if (row.literal) return
  const until = row.until ?? decode(row.text).until
  if (!until) return
  const end = parseExpiryInstant(until)
  if (end === undefined) return
  if (until.length === 10) return end + 86400000
  const remainder = /\.\d{3}(\d+)/.exec(until)?.[1]
  return remainder && /[1-9]/.test(remainder) ? end + 1 : end
}

export function ended(row: RowFields & { literal?: true }, now: number): boolean {
  const end = endInstant(row)
  return end !== undefined && now >= end
}
