// File refs (Wave 6, K5 part): pure helpers for doriterm file references.
// Consumed by the remote-exec lane; this module registers no tools and no
// microlith. Refusal style (one style, used consistently): every validation
// refusal throws DoriSdkError with kind "usage", a precise code, and a
// non-empty hint, EXCEPT the two documented integrity outcomes below:
// atomicWriteRemoteFile reports a sha256 mismatch as { ok: false, ... }
// after leaving the .part file in place, and fetchAllVerified throws
// DoriSdkError kind "wrong_state" code "sha256_mismatch" because returning
// unverified bytes would break its contract.
//
// Grammar (case-sensitive, no URL-parser normalization anywhere):
//   doriterm://file/<remote>/<path>?sha256=<64 hex chars>
// - The prefix is exactly "doriterm://file/".
// - <remote> is the first path segment, percent-decoded. It must be
//   non-empty, not "." or "..", and contain no "/", "\", control chars.
// - <path> is the rest of the ref before "?". It must be non-empty, must
//   not start with "~" (tilde-leading paths are refused: no shell home
//   expansion semantics on a remote), must not start with "/" and must
//   contain no empty segments (so "//" absolute-ish tricks and trailing
//   slashes refuse), no "." or ".." segments, and no "\" or control
//   chars. Each segment is percent-decoded before validation, so encoded
//   forms ("%2e%2e", "%7Euser", "%2F") refuse the same way their decoded
//   forms do. The returned path is the decoded, rejoined path.
// - Literal whitespace anywhere in the raw ref refuses; encode spaces as
//   "%20", which decodes to a space inside a segment.
// - The query is exactly one parameter, "sha256=<64 hex>". A missing "?",
//   a missing/empty value, a wrong length, non-hex characters, a second
//   "?" or a second parameter ("&..."), or a fragment ("#...") all refuse.
//   Accepted hex is case-insensitive; the returned sha256 is lower-cased.
//
// Atomic write semantics: bytes are written to "<path>.part-<suffix>" via
// transport.putPart, then sha256Hex(bytes) is compared with the ref sha256
// BEFORE any rename. Mismatch returns ok:false with partPath set (the .part
// file is left on the remote for inspection or cleanup) and rename is never
// called. Match calls transport.rename(remote, partPath, path) once and
// returns ok:true without partPath. Transport errors propagate unwrapped.
//
// Fetch semantics: fetchAllVerified reads the whole file and throws on any
// sha256 mismatch (it never returns unverified bytes). rangedFetch reads
// the caller-supplied ranges sequentially in the given order and returns
// their concatenation; it performs NO sha256 verification and makes NO
// integrity claim, even if the ranges happen to cover the whole file. Use
// fetchAllVerified whenever verified content matters. A transport read
// returning a byte count other than the requested range length refuses
// with kind "wrong_state" code "range_length_mismatch".

import { createHash, randomBytes } from "node:crypto"
import { DoriSdkError } from "../kernel/dori-helpers.ts"

export interface ParsedFileRef {
  /** Roster remote name (percent-decoded segment from the ref). */
  remote: string
  /** Decoded remote path, slash-joined segments, no leading slash. */
  path: string
  /** Lower-cased 64-char hex sha256 of the complete file content. */
  sha256: string
}

/** Alias for ParsedFileRef. */
export type FileRef = ParsedFileRef

export interface RemoteFileStat {
  exists: boolean
  size?: number
  sha256?: string
}

export interface ByteRange {
  /** Zero-based start offset. */
  offset: number
  /** Number of bytes to read; must be a positive integer. */
  length: number
}

/**
 * Structural port the remote-exec lane implements over its transport.
 * `path` is always the final decoded remote path. `tmpPath` is the
 * "<path>.part-<suffix>" staging path chosen by atomicWriteRemoteFile.
 * Helpers in this module never call `stat`; it is part of the port for
 * consumers (probes, listings) in the remote-exec lane.
 */
export interface RemoteFileTransport {
  stat(remote: string, path: string): Promise<RemoteFileStat>
  putPart(remote: string, path: string, tmpPath: string, bytes: Uint8Array): Promise<void>
  rename(remote: string, tmpPath: string, path: string): Promise<void>
  read(remote: string, path: string, range?: ByteRange): Promise<Uint8Array>
}

export interface AtomicWriteRemoteFileOptions {
  /**
   * Deterministic suffix used after ".part-". Defaults to 16 random hex
   * chars. Must be non-empty with no "/", "\", whitespace, or controls.
   */
  partSuffix?: string
}

export interface AtomicWriteRemoteFileResult {
  ok: boolean
  finalPath: string
  /** Present only when ok is false: the leftover .part path on the remote. */
  partPath?: string
  /** Actual sha256 hex of the supplied bytes. */
  sha256: string
  /** Expected sha256 hex from the ref (lower-cased). */
  expectedSha256: string
}

const PREFIX = "doriterm://file/"
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/

function usageRefusal(code: string, message: string, hint: string, details?: unknown): DoriSdkError {
  return new DoriSdkError("usage", message, {
    code,
    hint,
    ...(details !== undefined ? { details } : {}),
  })
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return false
}

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/** Lower-case 64-char hex sha256 of `bytes` (node:crypto precedent in script/prove-100.ts). */
export function sha256Hex(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) {
    throw usageRefusal("invalid_bytes", "sha256Hex requires a Uint8Array", "Pass the file bytes as a Uint8Array.")
  }
  return createHash("sha256").update(bytes).digest("hex")
}

function decodeSegment(raw: string, what: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw usageRefusal(
      "invalid_path_encoding",
      `${what} segment ${JSON.stringify(raw)} is not valid percent-encoding`,
      "Percent-encode every byte outside the URI-safe set (for example %20 for a space) and retry.",
      { segment: raw },
    )
  }
}

function validateDecodedRemote(remote: string): void {
  if (remote === "") {
    throw usageRefusal(
      "empty_remote",
      "file ref has an empty remote segment",
      "Use doriterm://file/<remote>/<path>?sha256=<64 hex> with a roster remote name.",
    )
  }
  if (remote === "." || remote === "..") {
    throw usageRefusal(
      "invalid_remote",
      `file ref remote ${JSON.stringify(remote)} is not a remote name`,
      "Use a roster remote name, not a dot segment.",
      { remote },
    )
  }
  if (remote.includes("/") || remote.includes("\\") || hasControl(remote) || hasControlOrWhitespace(remote)) {
    throw usageRefusal(
      "invalid_remote",
      `file ref remote ${JSON.stringify(remote)} contains a forbidden character`,
      "Use a roster remote name without slashes, backslashes, whitespace, or control characters.",
      { remote },
    )
  }
}

// Validates an already-decoded path (from percent-decoded segments in
// parseFileRef, or from a hand-built ParsedFileRef in the other entry
// points). Returns the rejoined decoded path.
function validateDecodedPath(path: string): string {
  if (path === "") {
    throw usageRefusal(
      "missing_path",
      "file ref has an empty path",
      "Use doriterm://file/<remote>/<path>?sha256=<64 hex> with a non-empty remote-relative path.",
    )
  }
  if (path.startsWith("~")) {
    throw usageRefusal(
      "tilde_path",
      `file ref path ${JSON.stringify(path)} is tilde-leading`,
      "Use an explicit remote-relative path; tilde home expansion is refused.",
      { path },
    )
  }
  if (path.startsWith("/")) {
    throw usageRefusal(
      "absolute_path",
      `file ref path ${JSON.stringify(path)} starts with "/"`,
      "Use a remote-relative path without a leading slash.",
      { path },
    )
  }
  if (path.includes("\\")) {
    throw usageRefusal(
      "invalid_path",
      `file ref path ${JSON.stringify(path)} contains a backslash`,
      "Use forward slashes as segment separators.",
      { path },
    )
  }
  if (hasControl(path)) {
    throw usageRefusal(
      "invalid_path",
      `file ref path ${JSON.stringify(path)} contains a control character`,
      "Remove control characters from the path.",
      { path },
    )
  }
  const segments = path.split("/")
  for (const segment of segments) {
    if (segment === "") {
      throw usageRefusal(
        "empty_segment",
        `file ref path ${JSON.stringify(path)} contains an empty segment ("//" or a trailing slash)`,
        "Use single-slash-separated path segments with no trailing slash.",
        { path },
      )
    }
    if (segment === "." || segment === "..") {
      throw usageRefusal(
        "path_traversal",
        `file ref path ${JSON.stringify(path)} contains a ${JSON.stringify(segment)} segment`,
        "Use a normalized remote-relative path without dot segments.",
        { path, segment },
      )
    }
    if (segment.includes("/")) {
      throw usageRefusal(
        "invalid_path_encoding",
        `file ref path segment ${JSON.stringify(segment)} contains an encoded slash`,
        "Do not encode \"/\" inside a segment; use it as the segment separator instead.",
        { path, segment },
      )
    }
  }
  return segments.join("/")
}

/**
 * Parses `doriterm://file/<remote>/<path>?sha256=<64hex>` into
 * { remote, path, sha256 } with the path percent-decoded and the sha256
 * lower-cased. Every refusal throws DoriSdkError kind "usage" with a
 * precise code and hint; see the module header for the full grammar.
 */
export function parseFileRef(ref: string): ParsedFileRef {
  if (typeof ref !== "string" || ref === "") {
    throw usageRefusal(
      "invalid_scheme",
      "file ref must be a non-empty doriterm://file/ ref string",
      "Pass doriterm://file/<remote>/<path>?sha256=<64 hex>.",
    )
  }
  if (hasControlOrWhitespace(ref)) {
    throw usageRefusal(
      "invalid_path_encoding",
      "file ref contains literal whitespace or control characters",
      "Percent-encode spaces as %20 and remove control characters.",
    )
  }
  if (ref.includes("#")) {
    throw usageRefusal(
      "unexpected_fragment",
      "file ref contains a \"#\" fragment, which the grammar does not allow",
      "Drop the fragment; only ?sha256=<64 hex> may follow the path. Encode a literal # in a name as %23.",
    )
  }
  if (!ref.startsWith(PREFIX)) {
    const schemeOk = ref.startsWith("doriterm://")
    throw usageRefusal(
      schemeOk ? "missing_file_prefix" : "invalid_scheme",
      schemeOk
        ? `file ref ${JSON.stringify(ref)} does not start with "doriterm://file/"`
        : `file ref ${JSON.stringify(ref)} does not use the doriterm:// scheme`,
      "Use exactly doriterm://file/<remote>/<path>?sha256=<64 hex>.",
      { ref },
    )
  }

  const rest = ref.slice(PREFIX.length)
  const queryIndex = rest.indexOf("?")
  if (queryIndex === -1) {
    throw usageRefusal(
      "missing_sha256",
      "file ref is missing the ?sha256=<64 hex> query",
      "Append ?sha256=<64 hex> with the sha256 of the complete file content.",
    )
  }
  const pathPart = rest.slice(0, queryIndex)
  const query = rest.slice(queryIndex + 1)

  const sha256 = parseShaQuery(query)

  const slashIndex = pathPart.indexOf("/")
  if (slashIndex === -1) {
    // A lone segment is a remote with no path at all; an empty one is an
    // empty remote. Both refuse before anything else is considered.
    const rawRemote = pathPart
    if (rawRemote === "") {
      throw usageRefusal(
        "empty_remote",
        "file ref has an empty remote segment",
        "Use doriterm://file/<remote>/<path>?sha256=<64 hex> with a roster remote name.",
      )
    }
    throw usageRefusal(
      "missing_path",
      `file ref ${JSON.stringify(ref)} has a remote but no "/<path>"`,
      "Use doriterm://file/<remote>/<path>?sha256=<64 hex> with a non-empty remote-relative path.",
      { ref },
    )
  }
  const rawRemote = pathPart.slice(0, slashIndex)
  const rawPath = pathPart.slice(slashIndex + 1)
  if (rawRemote === "") {
    throw usageRefusal(
      "empty_remote",
      "file ref has an empty remote segment",
      "Use doriterm://file/<remote>/<path>?sha256=<64 hex> with a roster remote name.",
    )
  }
  const remote = decodeSegment(rawRemote, "remote")
  validateDecodedRemote(remote)

  if (rawPath.startsWith("/")) {
    throw usageRefusal(
      "absolute_path",
      `file ref path ${JSON.stringify(rawPath)} starts with "/" (empty segment after the remote)`,
      "Use a remote-relative path; a doubled slash after the remote makes it absolute-ish and is refused.",
      { path: rawPath },
    )
  }
  const segments = rawPath.split("/").map((raw) => {
    const decoded = decodeSegment(raw, "path")
    if (decoded.includes("/") || decoded.includes("\\")) {
      throw usageRefusal(
        "invalid_path_encoding",
        `file ref path segment ${JSON.stringify(raw)} decodes to ${JSON.stringify(decoded)}, which contains a separator`,
        "Do not encode \"/\" or \"\\\" inside a segment; use \"/\" as the segment separator instead.",
        { segment: raw },
      )
    }
    return decoded
  })
  const path = validateDecodedPath(segments.join("/"))

  return { remote, path, sha256 }
}

function parseShaQuery(query: string): string {
  if (query === "") {
    throw usageRefusal(
      "missing_sha256",
      "file ref query is empty",
      "Use exactly one query parameter: ?sha256=<64 hex>.",
    )
  }
  if (query.includes("?")) {
    throw usageRefusal(
      "unexpected_query_param",
      "file ref query contains a second \"?\"",
      "Use exactly one query parameter: ?sha256=<64 hex>.",
    )
  }
  const parts = query.split("&")
  if (parts.length > 1) {
    throw usageRefusal(
      "unexpected_query_param",
      `file ref query has junk beyond the sha256 param: ${JSON.stringify(query)}`,
      "Use exactly one query parameter: ?sha256=<64 hex>.",
      { query },
    )
  }
  const part = parts[0] ?? ""
  const eqIndex = part.indexOf("=")
  if (eqIndex === -1) {
    throw usageRefusal(
      "missing_sha256",
      `file ref query param ${JSON.stringify(part)} has no "=value"`,
      "Use exactly ?sha256=<64 hex>.",
      { query },
    )
  }
  const name = part.slice(0, eqIndex)
  const value = part.slice(eqIndex + 1)
  if (name !== "sha256") {
    throw usageRefusal(
      "unexpected_query_param",
      `file ref query param ${JSON.stringify(name)} is not "sha256"`,
      "Use exactly one query parameter: ?sha256=<64 hex>.",
      { query, param: name },
    )
  }
  if (value.includes("=")) {
    throw usageRefusal(
      "invalid_sha256_hex",
      "file ref sha256 value contains an extra \"=\"",
      "Use exactly ?sha256=<64 hex chars, no separators>.",
      { query },
    )
  }
  if (value === "") {
    throw usageRefusal(
      "missing_sha256",
      "file ref sha256 value is empty",
      "Use ?sha256=<64 hex> with the sha256 of the complete file content.",
    )
  }
  if (value.length !== 64) {
    throw usageRefusal(
      "invalid_sha256_length",
      `file ref sha256 has ${value.length} chars, expected exactly 64`,
      "Use the full 64-char hex sha256 of the complete file content.",
      { length: value.length },
    )
  }
  if (!SHA256_HEX_RE.test(value)) {
    throw usageRefusal(
      "invalid_sha256_hex",
      "file ref sha256 contains non-hex characters",
      "Use only hex characters 0-9 and a-f in the sha256 value.",
    )
  }
  return value.toLowerCase()
}

// Re-validates a (possibly hand-built) ParsedFileRef at every other entry
// point and returns a normalized copy. The path here is already decoded,
// so percent-encoded traversal in object form is a literal filename and
// is not decoded a second time.
function normalizeParsedRef(ref: ParsedFileRef): ParsedFileRef {
  if (typeof ref !== "object" || ref === null || Array.isArray(ref)) {
    throw usageRefusal(
      "invalid_ref",
      "parsed file ref must be an object with remote, path, and sha256",
      "Pass the result of parseFileRef, or an object with those three fields.",
    )
  }
  const { remote, path, sha256 } = ref
  if (typeof remote !== "string") {
    throw usageRefusal("invalid_remote", "parsed file ref remote must be a string", "Pass a roster remote name as remote.")
  }
  validateDecodedRemote(remote)
  if (typeof path !== "string") {
    throw usageRefusal("invalid_path", "parsed file ref path must be a string", "Pass a remote-relative path as path.")
  }
  const checkedPath = validateDecodedPath(path)
  if (typeof sha256 !== "string" || sha256.length !== 64) {
    throw usageRefusal(
      "invalid_sha256_length",
      "parsed file ref sha256 must be exactly 64 hex chars",
      "Pass the full 64-char hex sha256 of the complete file content.",
    )
  }
  if (!SHA256_HEX_RE.test(sha256)) {
    throw usageRefusal(
      "invalid_sha256_hex",
      "parsed file ref sha256 contains non-hex characters",
      "Use only hex characters 0-9 and a-f in sha256.",
    )
  }
  return { remote, path: checkedPath, sha256: sha256.toLowerCase() }
}

function assertTransport(transport: RemoteFileTransport): void {
  if (typeof transport !== "object" || transport === null) {
    throw usageRefusal(
      "invalid_transport",
      "a RemoteFileTransport is required",
      "Pass a transport implementing stat, putPart, rename, and read.",
    )
  }
}

/**
 * Atomically writes `bytes` to the ref path on the ref remote: putPart to
 * "<path>.part-<suffix>", sha256 check, then rename only on match. A
 * mismatch returns { ok:false, partPath, sha256: actual, expectedSha256 }
 * and never calls rename. Invalid refs or bytes refuse with a usage
 * DoriSdkError before any transport call. Transport errors propagate.
 */
export async function atomicWriteRemoteFile(
  transport: RemoteFileTransport,
  ref: ParsedFileRef,
  bytes: Uint8Array,
  options: AtomicWriteRemoteFileOptions = {},
): Promise<AtomicWriteRemoteFileResult> {
  assertTransport(transport)
  const checked = normalizeParsedRef(ref)
  if (!(bytes instanceof Uint8Array)) {
    throw usageRefusal("invalid_bytes", "atomicWriteRemoteFile requires bytes as a Uint8Array", "Pass the file content as a Uint8Array.")
  }
  const suffix =
    options.partSuffix !== undefined ? options.partSuffix : randomBytes(8).toString("hex")
  if (suffix === "" || suffix.includes("/") || suffix.includes("\\") || hasControlOrWhitespace(suffix)) {
    throw usageRefusal(
      "invalid_part_suffix",
      `part suffix ${JSON.stringify(suffix)} is empty or contains a forbidden character`,
      "Pass a partSuffix with no slashes, backslashes, whitespace, or control characters.",
      { partSuffix: suffix },
    )
  }
  const partPath = `${checked.path}.part-${suffix}`
  await transport.putPart(checked.remote, checked.path, partPath, bytes)
  const actual = sha256Hex(bytes)
  if (actual !== checked.sha256) {
    return {
      ok: false,
      finalPath: checked.path,
      partPath,
      sha256: actual,
      expectedSha256: checked.sha256,
    }
  }
  await transport.rename(checked.remote, partPath, checked.path)
  return {
    ok: true,
    finalPath: checked.path,
    sha256: actual,
    expectedSha256: checked.sha256,
  }
}

/**
 * Reads the complete remote file and verifies its sha256 against the ref.
 * Returns the bytes only on match; a mismatch throws DoriSdkError kind
 * "wrong_state" code "sha256_mismatch" and no bytes are returned.
 */
export async function fetchAllVerified(
  transport: RemoteFileTransport,
  ref: ParsedFileRef,
): Promise<Uint8Array> {
  assertTransport(transport)
  const checked = normalizeParsedRef(ref)
  const bytes = await transport.read(checked.remote, checked.path)
  if (!(bytes instanceof Uint8Array)) {
    throw new DoriSdkError("wrong_state", "transport.read returned non-Uint8Array bytes for a full fetch", {
      code: "invalid_transport_result",
      hint: "Fix the transport read implementation to return a Uint8Array.",
      details: { remote: checked.remote, path: checked.path },
    })
  }
  const actual = sha256Hex(bytes)
  if (actual !== checked.sha256) {
    throw new DoriSdkError(
      "wrong_state",
      `sha256 mismatch fetching ${JSON.stringify(checked.path)} from ${JSON.stringify(checked.remote)}: expected ${checked.sha256}, got ${actual}`,
      {
        code: "sha256_mismatch",
        hint: "Do not trust the fetched bytes. Re-fetch, or have the sender re-upload the content named by the ref.",
        details: {
          remote: checked.remote,
          path: checked.path,
          expectedSha256: checked.sha256,
          actualSha256: actual,
        },
      },
    )
  }
  return bytes
}

function validateRanges(ranges: readonly ByteRange[]): ByteRange[] {
  if (!Array.isArray(ranges) || ranges.length === 0) {
    throw usageRefusal(
      "invalid_ranges",
      "rangedFetch requires at least one range",
      "Pass one or more { offset, length } ranges in the order they should be concatenated.",
    )
  }
  return ranges.map((range, index) => {
    if (typeof range !== "object" || range === null || Array.isArray(range)) {
      throw usageRefusal(
        "invalid_range",
        `range at index ${index} must be an { offset, length } object`,
        "Pass ranges as { offset: <non-negative integer>, length: <positive integer> }.",
        { index },
      )
    }
    const { offset, length } = range
    if (!Number.isInteger(offset) || offset < 0) {
      throw usageRefusal(
        "invalid_range",
        `range at index ${index} has offset ${String(offset)}; expected a non-negative integer`,
        "Use a zero-based non-negative integer offset.",
        { index, offset },
      )
    }
    if (!Number.isInteger(length) || length <= 0) {
      throw usageRefusal(
        "invalid_range",
        `range at index ${index} has length ${String(length)}; expected a positive integer`,
        "Use a positive integer length.",
        { index, length },
      )
    }
    return { offset, length }
  })
}

/**
 * Fetches the given ranges sequentially in the given order and returns
 * their concatenation in that order. No sha256 verification is performed
 * and no integrity claim is made (see the module header); use
 * fetchAllVerified for a verified complete read. All ranges are validated
 * before the first transport call.
 */
export async function rangedFetch(
  transport: RemoteFileTransport,
  ref: ParsedFileRef,
  ranges: readonly ByteRange[],
): Promise<Uint8Array> {
  assertTransport(transport)
  const checked = normalizeParsedRef(ref)
  const checkedRanges = validateRanges(ranges)

  const chunks: Uint8Array[] = []
  let total = 0
  for (const [index, range] of checkedRanges.entries()) {
    const chunk = await transport.read(checked.remote, checked.path, { offset: range.offset, length: range.length })
    if (!(chunk instanceof Uint8Array)) {
      throw new DoriSdkError("wrong_state", `transport.read returned non-Uint8Array bytes for range at index ${index}`, {
        code: "invalid_transport_result",
        hint: "Fix the transport read implementation to return a Uint8Array.",
        details: { remote: checked.remote, path: checked.path, index, offset: range.offset, length: range.length },
      })
    }
    if (chunk.length !== range.length) {
      throw new DoriSdkError(
        "wrong_state",
        `transport.read returned ${chunk.length} bytes for range at index ${index} (offset ${range.offset}), expected ${range.length}`,
        {
          code: "range_length_mismatch",
          hint: "Fix the transport to honor byte ranges exactly, then retry; partial ranges are never returned.",
          details: { remote: checked.remote, path: checked.path, index, offset: range.offset, expectedLength: range.length, actualLength: chunk.length },
        },
      )
    }
    chunks.push(chunk)
    total += chunk.length
  }

  const out = new Uint8Array(total)
  let cursor = 0
  for (const chunk of chunks) {
    out.set(chunk, cursor)
    cursor += chunk.length
  }
  return out
}
