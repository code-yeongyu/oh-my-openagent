import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { parseJsoncObject } from "./config.ts"
import {
  findTopLevelObjectBrace,
  locateTopLevelKeySpan,
  parseJsonc,
  scanJsoncValueEnd,
  skipJsoncWhitespaceAndComments,
  type TopLevelKeySpan,
} from "./jsonc.ts"

// Span-preserving installer edits for the global OpenCode config file.
// Text outside a replaced value span is preserved byte for byte, including
// comments. Text inside a replaced span is re-serialized, so comments
// inside that span are lost; callers that need them must not replace it.

export const DROP_IN_SHIM_MARKER = "omo-opencode-port/dist/index.js" as const

export class OpencodeConfigWriteError extends Error {
  readonly code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = "OpencodeConfigWriteError"
    this.code = code
  }
}

export class RefusedForeignShimError extends Error {
  constructor(shimPath: string) {
    super(`refusing to remove foreign shim at ${shimPath}: content is not an omo-opencode-port drop-in re-export`)
    this.name = "RefusedForeignShimError"
  }
}

const UNSAFE_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"])

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function cloneSanitized(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => cloneSanitized(entry))
  if (!isRecordValue(value)) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (UNSAFE_CONFIG_KEYS.has(k)) continue
    out[k] = cloneSanitized(v)
  }
  return out
}

// Plain records deep-merge key by key. Scalars and arrays are taken whole
// from the preferred side. Prototype-pollution keys are dropped at every
// level, matching the merge semantics in kernel/config.ts.
function mergeValues(
  existing: unknown,
  incoming: unknown,
  prefer: "existing" | "incoming",
): unknown {
  if (isRecordValue(existing) && isRecordValue(incoming)) {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(existing)) {
      if (UNSAFE_CONFIG_KEYS.has(k)) continue
      out[k] = k in incoming && !UNSAFE_CONFIG_KEYS.has(k) ? mergeValues(existing[k], incoming[k], prefer) : cloneSanitized(existing[k])
    }
    for (const k of Object.keys(incoming)) {
      if (UNSAFE_CONFIG_KEYS.has(k) || k in out) continue
      out[k] = cloneSanitized(incoming[k])
    }
    return out
  }
  return cloneSanitized(prefer === "existing" ? existing : incoming)
}

// Serialize with two-space indent, shifted so nested lines align under a
// top-level key written at two-space indent.
function indentSerialized(value: unknown): string {
  return JSON.stringify(value, null, 2)
    .split("\n")
    .map((line, index) => (index === 0 ? line : `  ${line}`))
    .join("\n")
}

function parseObjectDocument(text: string, label: string): Record<string, unknown> {
  const doc = parseJsoncObject(text)
  if (doc === undefined) throw new Error(`${label}: document is not a valid JSONC object`)
  return doc
}

// Insert `"key": value` as the first property of the top-level object.
// Everything after the opening brace (existing properties, comments,
// whitespace) is preserved; the new property line is placed before it.
function insertFirstProperty(text: string, key: string, value: unknown): string {
  const brace = findTopLevelObjectBrace(text)
  if (brace === -1) throw new Error("document is not a JSONC object")
  const after = brace + 1
  const property = `${JSON.stringify(key)}: ${indentSerialized(value)}`
  const next = skipJsoncWhitespaceAndComments(text, after)
  if (text[next] === "}") {
    return `${text.slice(0, after)}\n  ${property}\n${text.slice(next)}`
  }
  const tail = text.slice(after)
  const needsSpace = tail.length > 0 && !/\s/.test(tail[0]!) && !tail.startsWith("/")
  return `${text.slice(0, after)}\n  ${property},${needsSpace ? " " : ""}${tail}`
}

export interface MergeOpencodeBlockOptions {
  prefer: "existing" | "incoming"
}

// Merge `block` into the top-level "opencode" key of a JSONC document.
// When the key exists, only its value span is replaced (comments inside
// that span are lost; comments outside it are preserved). When it is
// absent, the key is inserted as the first property. A non-object
// existing value is treated as an empty block and replaced by the merge.
export function mergeOpencodeBlockIntoText(
  text: string,
  block: Record<string, unknown>,
  options: MergeOpencodeBlockOptions,
): string {
  if (!options || (options.prefer !== "existing" && options.prefer !== "incoming")) {
    throw new Error('mergeOpencodeBlockIntoText requires options { prefer: "existing" | "incoming" }')
  }
  const doc = parseObjectDocument(text, "mergeOpencodeBlockIntoText")
  const span = locateTopLevelKeySpan(text, "opencode")
  if (span === undefined) {
    return insertFirstProperty(text, "opencode", cloneSanitized(block))
  }
  const existingParsed: unknown = parseJsonc(text.slice(span.valueStart, span.valueEnd))
  const existingBlock: unknown = isRecordValue(existingParsed) ? (doc["opencode"] as unknown) : {}
  const merged = mergeValues(existingBlock, block, options.prefer)
  return `${text.slice(0, span.valueStart)}${indentSerialized(merged)}${text.slice(span.valueEnd)}`
}

export type PluginSpec = string | readonly [string, ...unknown[]]

export interface UpsertPluginSpecOptions {
  matchValues?: readonly string[]
}

function specKeyOf(spec: PluginSpec): string {
  const key = typeof spec === "string" ? spec : spec[0]
  if (typeof key !== "string" || key === "") {
    throw new Error("plugin spec must be a non-empty string or a [spec, ...options] tuple")
  }
  return key
}

function isOwnPluginEntry(entry: unknown, matchValues: ReadonlySet<string>): boolean {
  if (typeof entry === "string") return matchValues.has(entry)
  if (Array.isArray(entry) && typeof entry[0] === "string") return matchValues.has(entry[0])
  return false
}

// Element spans (value ranges) of the entries of a JSONC array whose
// opening bracket is at arrayStart and whose closing bracket ends the
// span at arrayEnd.
function scanArrayElementSpans(text: string, arrayStart: number, arrayEnd: number): TopLevelKeySpan[] {
  const spans: TopLevelKeySpan[] = []
  let i = arrayStart + 1
  for (;;) {
    i = skipJsoncWhitespaceAndComments(text, i)
    if (i >= arrayEnd - 1 || text[i] === "]") return spans
    if (text[i] === ",") {
      i += 1
      continue
    }
    const valueEnd = scanJsoncValueEnd(text, i)
    spans.push({ valueStart: i, valueEnd })
    i = valueEnd
  }
}

// Rebuild path: drop every own entry and place the spec where the first
// own entry was (or append it). Comments inside the array are lost here.
function rebuiltPluginEntries(entries: readonly unknown[], spec: PluginSpec, matchValues: ReadonlySet<string>): unknown[] {
  const out: unknown[] = []
  let inserted = false
  for (const entry of entries) {
    if (isOwnPluginEntry(entry, matchValues)) {
      if (!inserted) {
        out.push(spec)
        inserted = true
      }
      continue
    }
    out.push(entry)
  }
  if (!inserted) out.push(spec)
  return out
}

// Upsert this plugin's entry in the top-level "plugin" array. Entries
// that denote this plugin (a string in matchValues plus the spec itself,
// or a tuple whose first element is in that set) are replaced by the
// single spec entry; all other entries are preserved. When the key is
// absent it is inserted as the first property holding only the spec.
// The common paths are surgical (replace or insert at element spans, so
// comments inside the array survive); collapsing duplicate own entries
// falls back to rebuilding the array text from the parsed entries.
export function upsertPluginSpecIntoText(
  text: string,
  spec: PluginSpec,
  options?: UpsertPluginSpecOptions | readonly string[],
): string {
  const matchValues = new Set<string>([specKeyOf(spec)])
  let extra: readonly string[] = []
  if (Array.isArray(options)) extra = options
  else if (typeof options === "object" && options !== null && "matchValues" in options) extra = options.matchValues ?? []
  for (const value of extra) matchValues.add(value)

  parseObjectDocument(text, "upsertPluginSpecIntoText")
  const span = locateTopLevelKeySpan(text, "plugin")
  if (span === undefined) return insertFirstProperty(text, "plugin", [spec])

  const parsed: unknown = parseJsonc(text.slice(span.valueStart, span.valueEnd))
  const specText = JSON.stringify(spec)

  if (!Array.isArray(parsed)) {
    const entries = isOwnPluginEntry(parsed, matchValues) ? [spec] : [parsed, spec]
    return `${text.slice(0, span.valueStart)}${indentSerialized(entries)}${text.slice(span.valueEnd)}`
  }

  const elementSpans = scanArrayElementSpans(text, span.valueStart, span.valueEnd)
  const matches = parsed
    .map((entry, index) => (isOwnPluginEntry(entry, matchValues) ? index : -1))
    .filter((index) => index >= 0)

  if (elementSpans.length !== parsed.length) {
    const entries = rebuiltPluginEntries(parsed, spec, matchValues)
    return `${text.slice(0, span.valueStart)}${indentSerialized(entries)}${text.slice(span.valueEnd)}`
  }

  if (matches.length === 0) {
    if (elementSpans.length === 0) {
      const insertAt = span.valueEnd - 1
      return `${text.slice(0, insertAt)}${specText}${text.slice(insertAt)}`
    }
    const last = elementSpans[elementSpans.length - 1]!
    const afterLast = skipJsoncWhitespaceAndComments(text, last.valueEnd)
    if (text[afterLast] === ",") {
      const insertAt = span.valueEnd - 1
      return `${text.slice(0, insertAt)} ${specText}${text.slice(insertAt)}`
    }
    return `${text.slice(0, last.valueEnd)}, ${specText}${text.slice(last.valueEnd)}`
  }

  if (matches.length === 1) {
    const match = elementSpans[matches[0]!]!
    return `${text.slice(0, match.valueStart)}${specText}${text.slice(match.valueEnd)}`
  }

  const entries = rebuiltPluginEntries(parsed, spec, matchValues)
  return `${text.slice(0, span.valueStart)}${indentSerialized(entries)}${text.slice(span.valueEnd)}`
}

export interface WriteOpencodeConfigFileOptions {
  backup?: boolean
  now?: (() => string | Date) | string | Date
}

export interface WriteOpencodeConfigFileResult {
  changed: boolean
  backupPath?: string
}

let tmpCounter = 0

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === "ENOENT"
}

function backupStamp(now: WriteOpencodeConfigFileOptions["now"]): string {
  const raw = typeof now === "function" ? now() : (now ?? new Date())
  const iso = raw instanceof Date ? raw.toISOString() : String(raw)
  const sanitized = iso.replace(/[^0-9A-Za-z]+/g, "-").replace(/^-+/, "").replace(/-+$/, "")
  return sanitized === "" ? "timestamp" : sanitized
}

// Read-modify-write a config file: run `mutate` on the current text
// (a missing file starts from "{}\n"), validate the result parses as a
// JSONC object, then write atomically (temp file in the same directory,
// then rename) preserving the existing file mode (0644 for new files).
// When backup is enabled (the default) the previous content is copied to
// "<path>.bak-omoport-<sanitized timestamp>" before the rename. An
// unchanged result writes nothing and makes no backup. Validation and
// mutate failures throw OpencodeConfigWriteError before the file is
// touched.
export function writeOpencodeConfigFile(
  path: string,
  mutate: (text: string) => string,
  opts: WriteOpencodeConfigFileOptions = {},
): WriteOpencodeConfigFileResult {
  let existed = false
  let original = "{}\n"
  let mode = 0o644
  try {
    original = readFileSync(path, "utf8")
    existed = true
    try {
      mode = statSync(path).mode & 0o7777
    } catch {
      mode = 0o644
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      throw new OpencodeConfigWriteError(`failed to read opencode config at ${path}: ${errorText(error)}`, "read-failed")
    }
  }

  let mutated: string
  try {
    mutated = mutate(original)
  } catch (error) {
    throw new OpencodeConfigWriteError(`opencode config mutate failed for ${path}: ${errorText(error)}`, "mutate-failed")
  }
  if (typeof mutated !== "string") {
    throw new OpencodeConfigWriteError(`opencode config mutate for ${path} did not return text`, "invalid-result")
  }
  if (mutated === original) return { changed: false }
  if (parseJsoncObject(mutated) === undefined) {
    throw new OpencodeConfigWriteError(`mutated opencode config at ${path} is not a valid JSONC object`, "invalid-result")
  }

  let backupPath: string | undefined
  let tmpPath: string | undefined
  try {
    mkdirSync(dirname(path), { recursive: true })
    if (existed && (opts.backup ?? true)) {
      const base = `${path}.bak-omoport-${backupStamp(opts.now)}`
      let candidate = base
      for (let suffix = 1; existsSync(candidate); suffix += 1) candidate = `${base}-${suffix}`
      copyFileSync(path, candidate)
      backupPath = candidate
    }
    tmpCounter += 1
    tmpPath = `${path}.tmp-omoport-${process.pid}-${tmpCounter}`
    writeFileSync(tmpPath, mutated, { encoding: "utf8", mode })
    renameSync(tmpPath, path)
  } catch (error) {
    if (tmpPath !== undefined && existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // Temp cleanup is best effort; the write error below is the signal.
      }
    }
    throw new OpencodeConfigWriteError(`failed to write opencode config at ${path}: ${errorText(error)}`, "write-failed")
  }
  return backupPath === undefined ? { changed: true } : { changed: true, backupPath }
}

export interface RemoveDropInShimOptions {
  expectedMarker?: string
}

// Remove a drop-in shim file only when it is ours: an export-from
// re-export whose source contains the expected marker (by default the
// omo-opencode-port dist entry). A missing file returns false. Foreign
// content throws RefusedForeignShimError and is left untouched.
export function removeDropInShim(shimPath: string, opts: RemoveDropInShimOptions = {}): boolean {
  if (!existsSync(shimPath)) return false
  const content = readFileSync(shimPath, "utf8")
  const marker = opts.expectedMarker ?? DROP_IN_SHIM_MARKER
  const isOurs = content.includes(marker) && /\bexport\b[\s\S]*\bfrom\b/.test(content)
  if (!isOurs) throw new RefusedForeignShimError(shimPath)
  unlinkSync(shimPath)
  return true
}
