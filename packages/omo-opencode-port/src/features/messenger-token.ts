import {
  closeSync as nodeCloseSync,
  fstatSync as nodeFstatSync,
  lstatSync as nodeLstatSync,
  openSync as nodeOpenSync,
  readSync as nodeReadSync,
} from "node:fs"
import { DoriSdkError } from "../kernel/dori-helpers.ts"
import { parseVaultSecretRef } from "./mesh-vault.ts"

// Messenger token loader (DORI-COMPAT-PLAN 2.2 dori-messenger row, 3.5 W4a,
// 6 R4, 7 W4a exit). Pure loader: no tools, no microlith, no logging. Lanes
// and tools receive only refs (env:NAME / file:path); token values stay in
// the referenced env var or token file and are returned only to the caller
// of loadTokenFromRef/loadTokenFile. Errors never carry a token value: no
// refusal echoes a literal-looking ref, file contents, or env values.
//
// Synchronous by design (kernel helpers precedent): lstat, then one open
// plus fstat plus read on a single descriptor, closed in a finally. The
// file must be a regular file (symlinks refuse via lstat), owned by the
// current uid when process.getuid exists, and match expectedMode
// permission bits exactly (default 0600). After reading, exactly one
// trailing newline sequence (CRLF, LF, or CR) is removed; all other
// whitespace is preserved. On platforms without getuid the owner check
// is skipped. Mode checks use POSIX permission bits, so platforms that
// do not expose them fail closed.
//
// Ref grammar mirrors mesh-vault (env:NAME / file:path) and cross-checks
// with its exported parseVaultSecretRef; extraction is local because the
// vault parser returns only the kind.

export type TokenRefKind = "env" | "file"

export type TokenRef = { kind: "env"; name: string } | { kind: "file"; path: string }

/** Minimal stat shape the loader needs; node Stats satisfies it structurally. */
export interface TokenStatLike {
  isFile: () => boolean
  mode: number
  uid?: number
  size?: number
}

/**
 * Injectable fs seam for tests. Every field is optional; omitted fields
 * fall back to the node sync functions. getuid follows one rule: undefined
 * means use process.getuid when available, explicit null means getuid is
 * unavailable and the owner check is skipped.
 */
export interface TokenFileDeps {
  lstatSync?: (path: string) => TokenStatLike
  openSync?: (path: string) => number
  fstatSync?: (fd: number) => TokenStatLike
  readSync?: (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => number
  closeSync?: (fd: number) => void
  getuid?: (() => number) | null
}

export interface LoadTokenFileOptions {
  /** Exact permission bits required; defaults to TOKEN_FILE_DEFAULT_MODE. */
  expectedMode?: number
  /** Injectable fs seam (see TokenFileDeps). */
  fs?: TokenFileDeps
}

export interface ConfiguredRefStatusOptions {
  /** Exact permission bits required for file refs; defaults to 0600. */
  expectedMode?: number
  /** Injectable fs seam; configuredRefStatus uses only lstatSync and getuid. */
  fs?: TokenFileDeps
}

/**
 * One configured-or-not row per input ref, in input order. Valid refs echo
 * the ref as given. Invalid refs carry invalid:true and kind:null, and a
 * literal-looking invalid ref is redacted to TOKEN_REF_REDACTED instead of
 * echoed. The invalid field is present only on invalid rows. No token
 * value is ever read or returned.
 */
export interface ConfiguredTokenRefStatus {
  ref: string
  kind: TokenRefKind | null
  configured: boolean
  invalid?: true
}

export const TOKEN_FILE_DEFAULT_MODE = 0o600 as const
export const TOKEN_FILE_MAX_BYTES = 65536 as const
export const TOKEN_REF_LITERAL_MAX_LENGTH = 256 as const
export const TOKEN_REF_REDACTED = "<redacted>" as const

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const WHITESPACE_PATTERN = /\s/
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/

// Key-like literal patterns, applied to values with no env:/file: prefix
// (and, for redaction, to whole invalid refs). A match means the value
// reads as a token itself rather than as a reference to one.
const LITERAL_TOKEN_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /\bghp_[A-Za-z0-9]{8,}/,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/,
  /\bAKIA[A-Z0-9]{12,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /^\s*Bearer\s+\S+/i,
]
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9+/=_-]{32,}$/

/**
 * Literal-token heuristic: true when the value reads as a token itself
 * (key-like prefix, bearer or JWT shape, bare opaque body of 32+ chars
 * with no path separators, or longer than the 256 char ref ceiling).
 * Pure; never echoes the value anywhere.
 */
export function isLiteralTokenLike(value: string): boolean {
  if (typeof value !== "string") return true
  if (value.length > TOKEN_REF_LITERAL_MAX_LENGTH) return true
  if (OPAQUE_TOKEN_PATTERN.test(value)) return true
  return LITERAL_TOKEN_PATTERNS.some((pattern) => pattern.test(value))
}

/**
 * Sane operator-supplied file path, mirroring the mesh-vault file grammar:
 * non-empty, not a bare root, no whitespace or control chars, no leading
 * dash, no protocol-relative or URL form, no query or fragment, and no
 * parent-traversal segment. Relative paths, dot segments, and tilde
 * prefixes are allowed; a downstream lstat refuses non-regular targets.
 */
function isSaneFilePath(path: string): boolean {
  if (path === "" || path === "/" || path === "\\") return false
  if (WHITESPACE_PATTERN.test(path) || CONTROL_PATTERN.test(path)) return false
  if (path.startsWith("//")) return false
  if (path.includes("://")) return false
  if (path.includes("?") || path.includes("#")) return false
  if (path.startsWith("-")) return false
  const segments = path.split(/[\\/]+/)
  if (segments.some((segment) => segment === "..")) return false
  return true
}

function isValidExpectedMode(mode: number): boolean {
  return typeof mode === "number" && Number.isInteger(mode) && mode >= 0 && mode <= 0o7777
}

function formatMode(mode: number): string {
  return `0o${(mode & 0o7777).toString(8).padStart(3, "0")}`
}

function usageError(code: string, message: string, hint: string): DoriSdkError {
  return new DoriSdkError("usage", message, { code, hint })
}

function notFoundError(code: string, message: string, hint: string, details: unknown): DoriSdkError {
  return new DoriSdkError("not_found", message, { code, hint, details })
}

function wrongStateError(code: string, message: string, hint: string, details: unknown): DoriSdkError {
  return new DoriSdkError("wrong_state", message, { code, hint, details })
}

function errorCodeOf(err: unknown): string | undefined {
  if (err === null || typeof err !== "object" || Array.isArray(err)) return undefined
  const code = (err as Record<string, unknown>)["code"]
  return typeof code === "string" ? code : undefined
}

/** Maps raw fs errors to the SDK dialect without embedding the raw message. */
function mapFsError(err: unknown, path: string): DoriSdkError {
  const code = errorCodeOf(err)
  if (code === "ENOENT" || code === "ENOTDIR") {
    return notFoundError(
      "token_file_not_found",
      `token file ${path} was not found`,
      "Create the token file or fix the file: path in the ref.",
      { path },
    )
  }
  if (code === "ELOOP") {
    return wrongStateError(
      "token_file_not_regular",
      `token file ${path} is not a regular file`,
      "Replace the symlink or loop with a regular file owned by the current user.",
      { path },
    )
  }
  return wrongStateError(
    "token_file_unreadable",
    `token file ${path} could not be read`,
    "Check the token file path and its permissions, then retry.",
    { path },
  )
}

type StatProblem =
  | { type: "not_regular" }
  | { type: "stat_unavailable" }
  | { type: "wrong_owner"; expectedUid: number; actualUid: number }
  | { type: "wrong_mode"; expectedMode: number; actualMode: number }

function resolveGetuid(deps: TokenFileDeps | undefined): (() => number) | null {
  const injected = deps?.getuid
  if (injected !== undefined) return injected
  if (typeof process.getuid === "function") {
    const processGetuid = process.getuid
    return () => processGetuid()
  }
  return null
}

/**
 * Shared stat gate for lstat and fstat results (and, as a boolean, for
 * configuredRefStatus): regular file, owner uid when both sides report
 * one, and exact permission bits. Returns the first problem found.
 */
function checkTokenStat(
  stat: TokenStatLike,
  expectedMode: number,
  getuid: (() => number) | null,
): StatProblem | undefined {
  let isFile = false
  try {
    isFile = typeof stat.isFile === "function" && stat.isFile()
  } catch {
    isFile = false
  }
  if (!isFile) return { type: "not_regular" }
  if (typeof stat.mode !== "number" || !Number.isFinite(stat.mode)) return { type: "stat_unavailable" }
  if (getuid !== null && typeof stat.uid === "number") {
    let expectedUid: number | undefined
    try {
      expectedUid = getuid()
    } catch {
      expectedUid = undefined
    }
    if (typeof expectedUid === "number" && stat.uid !== expectedUid) {
      return { type: "wrong_owner", expectedUid, actualUid: stat.uid }
    }
  }
  const actualMode = stat.mode & 0o7777
  if (actualMode !== expectedMode) return { type: "wrong_mode", expectedMode, actualMode }
  return undefined
}

function throwForStatProblem(problem: StatProblem, path: string): never {
  if (problem.type === "not_regular") {
    throw wrongStateError(
      "token_file_not_regular",
      `token file ${path} is not a regular file`,
      "Point the ref at a regular file; symlinks, directories, and special files refuse.",
      { path },
    )
  }
  if (problem.type === "stat_unavailable") {
    throw wrongStateError(
      "token_file_unreadable",
      `token file ${path} could not be stat-checked`,
      "Check the token file path and its permissions, then retry.",
      { path },
    )
  }
  if (problem.type === "wrong_owner") {
    throw wrongStateError(
      "token_file_wrong_owner",
      `token file ${path} is owned by uid ${problem.actualUid}, expected uid ${problem.expectedUid}`,
      "Transfer ownership of the token file to the current user.",
      { path, expectedUid: problem.expectedUid, actualUid: problem.actualUid },
    )
  }
  const expected = formatMode(problem.expectedMode)
  const actual = formatMode(problem.actualMode)
  throw wrongStateError(
    "token_file_wrong_mode",
    `token file ${path} has mode ${actual}, expected ${expected}`,
    `Set the token file mode to ${expected} (for example chmod ${problem.expectedMode.toString(8)} ${path}).`,
    { path, expectedMode: expected, actualMode: actual },
  )
}

function validateTokenStat(
  stat: TokenStatLike,
  path: string,
  expectedMode: number,
  getuid: (() => number) | null,
): void {
  const problem = checkTokenStat(stat, expectedMode, getuid)
  if (problem !== undefined) throwForStatProblem(problem, path)
}

/** Removes exactly one trailing newline sequence: CRLF, LF, or CR. */
function trimOneTrailingNewline(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2)
  if (text.endsWith("\n") || text.endsWith("\r")) return text.slice(0, -1)
  return text
}

/**
 * Parses a token ref into its discriminated shape. Only env:NAME (shell
 * style name, 1 to 128 chars) and file:<sane path> are recognized; the
 * grammar mirrors mesh-vault and is cross-checked with its exported
 * parseVaultSecretRef. Refusals are DoriSdkError usage errors with codes
 * token_ref_empty, token_ref_invalid_env, token_ref_invalid_file,
 * token_ref_literal (a no-prefix value that reads as a token itself), and
 * token_ref_missing_prefix (any other no-prefix value). No refusal echoes
 * the input. The env parameter is accepted for signature symmetry with
 * loadTokenFromRef; grammar resolution is env-independent and ignores it.
 */
export function resolveTokenRef(ref: string, env?: NodeJS.ProcessEnv): TokenRef {
  void env
  if (typeof ref !== "string" || ref.trim() === "") {
    throw usageError(
      "token_ref_empty",
      "token ref is empty",
      "Pass a token ref: env:NAME or file:<path>. Literal token values are never accepted here.",
    )
  }
  if (ref.startsWith("env:")) {
    const name = ref.slice("env:".length)
    if (!ENV_NAME_PATTERN.test(name) || parseVaultSecretRef(ref) !== "env") {
      throw usageError(
        "token_ref_invalid_env",
        "token ref env: name is invalid",
        "Use env:NAME where NAME matches [A-Za-z_][A-Za-z0-9_]{0,127}.",
      )
    }
    return { kind: "env", name }
  }
  if (ref.startsWith("file:")) {
    const path = ref.slice("file:".length)
    if (!isSaneFilePath(path) || parseVaultSecretRef(ref) !== "file") {
      throw usageError(
        "token_ref_invalid_file",
        "token ref file: path is invalid",
        "Use file:<path> with a whitespace-free path, no leading dash, and no parent-traversal segment.",
      )
    }
    return { kind: "file", path }
  }
  if (isLiteralTokenLike(ref)) {
    throw usageError(
      "token_ref_literal",
      "token ref refused: a literal token value is not a ref",
      "Pass a ref instead: env:NAME or file:<path>; keep the value in that store.",
    )
  }
  throw usageError(
    "token_ref_missing_prefix",
    "token ref has no recognized prefix",
    "Pass a token ref: env:NAME or file:<path>.",
  )
}

/**
 * Loads a token from a regular token file. One lstat, then a single open
 * whose descriptor is fstat-checked and read to EOF (closed in a finally),
 * so the validation and the bytes come from the same file. The file must
 * be regular, match expectedMode permission bits exactly (default 0600),
 * and be owned by the current uid when getuid is available. Exactly one
 * trailing newline sequence is trimmed; all other whitespace is kept.
 * Refusals never include file content.
 */
export function loadTokenFile(path: string, opts: LoadTokenFileOptions = {}): string {
  if (typeof path !== "string" || path.trim() === "" || !isSaneFilePath(path)) {
    throw usageError(
      "token_file_invalid_path",
      "token file path is invalid",
      "Pass a whitespace-free token file path with no leading dash and no parent-traversal segment.",
    )
  }
  const expectedMode = opts.expectedMode ?? TOKEN_FILE_DEFAULT_MODE
  if (!isValidExpectedMode(expectedMode)) {
    throw usageError(
      "token_file_invalid_expected_mode",
      "expectedMode must be an integer between 0o0000 and 0o7777",
      "Pass expectedMode as permission bits, for example 0o600.",
    )
  }
  const deps = opts.fs ?? {}
  const lstatSync = deps.lstatSync ?? ((p: string): TokenStatLike => nodeLstatSync(p))
  const openSync = deps.openSync ?? ((p: string): number => nodeOpenSync(p, "r"))
  const fstatSync = deps.fstatSync ?? ((fd: number): TokenStatLike => nodeFstatSync(fd))
  const readSyncFn =
    deps.readSync ??
    ((fd: number, buffer: Buffer, offset: number, length: number, position: number | null): number =>
      nodeReadSync(fd, buffer, offset, length, position))
  const closeSync = deps.closeSync ?? ((fd: number): void => nodeCloseSync(fd))
  const getuid = resolveGetuid(deps)

  let initialStat: TokenStatLike
  try {
    initialStat = lstatSync(path)
  } catch (err) {
    throw mapFsError(err, path)
  }
  validateTokenStat(initialStat, path, expectedMode, getuid)

  let fd: number
  try {
    fd = openSync(path)
  } catch (err) {
    throw mapFsError(err, path)
  }

  let text: string
  try {
    let fdStat: TokenStatLike
    try {
      fdStat = fstatSync(fd)
    } catch (err) {
      throw mapFsError(err, path)
    }
    validateTokenStat(fdStat, path, expectedMode, getuid)
    if (typeof fdStat.size === "number" && fdStat.size > TOKEN_FILE_MAX_BYTES) {
      throw wrongStateError(
        "token_file_too_large",
        `token file ${path} exceeds the ${TOKEN_FILE_MAX_BYTES} byte limit`,
        "Store a single token in the token file; multi-token files refuse.",
        { path, maxBytes: TOKEN_FILE_MAX_BYTES },
      )
    }
    const chunks: Buffer[] = []
    let total = 0
    const scratch = Buffer.alloc(4096)
    for (;;) {
      let bytesRead: number
      try {
        bytesRead = readSyncFn(fd, scratch, 0, scratch.length, null)
      } catch (err) {
        throw mapFsError(err, path)
      }
      if (bytesRead === 0) break
      if (bytesRead < 0) {
        throw wrongStateError(
          "token_file_unreadable",
          `token file ${path} could not be read`,
          "Check the token file path and its permissions, then retry.",
          { path },
        )
      }
      total += bytesRead
      if (total > TOKEN_FILE_MAX_BYTES) {
        throw wrongStateError(
          "token_file_too_large",
          `token file ${path} exceeds the ${TOKEN_FILE_MAX_BYTES} byte limit`,
          "Store a single token in the token file; multi-token files refuse.",
          { path, maxBytes: TOKEN_FILE_MAX_BYTES },
        )
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
    }
    text = Buffer.concat(chunks).toString("utf8")
  } finally {
    try {
      closeSync(fd)
    } catch {
      // A close failure must not mask a successful read or an in-flight refusal.
    }
  }

  const token = trimOneTrailingNewline(text)
  if (token.trim() === "") {
    throw wrongStateError(
      "token_file_empty",
      `token file ${path} is empty or whitespace only`,
      "Write the token value into the token file, then retry.",
      { path },
    )
  }
  if (token.includes("\0")) {
    throw wrongStateError(
      "token_file_invalid_content",
      `token file ${path} contains a NUL byte`,
      "Rewrite the token file with the plain token text.",
      { path },
    )
  }
  return token
}

/**
 * Resolves a ref and loads its token. env:NAME reads the named variable
 * from env (default process.env) and returns it verbatim; a missing or
 * empty/whitespace-only variable refuses as not_found naming the variable
 * only. file:<path> delegates to loadTokenFile.
 */
export function loadTokenFromRef(
  ref: string,
  env?: NodeJS.ProcessEnv,
  opts?: LoadTokenFileOptions,
): string {
  const sourceEnv = env ?? process.env
  const resolved = resolveTokenRef(ref, sourceEnv)
  if (resolved.kind === "env") {
    const value = sourceEnv[resolved.name]
    if (value === undefined) {
      throw notFoundError(
        "token_env_not_found",
        `environment variable ${resolved.name} is not set`,
        `Set ${resolved.name} in the environment or point the ref at a token file.`,
        { name: resolved.name },
      )
    }
    if (value.trim() === "") {
      throw notFoundError(
        "token_env_empty",
        `environment variable ${resolved.name} is empty`,
        `Set ${resolved.name} to the token value or point the ref at a token file.`,
        { name: resolved.name },
      )
    }
    return value
  }
  return loadTokenFile(resolved.path, opts)
}

function configuredStatusRef(ref: string): string {
  return isLiteralTokenLike(ref) ? TOKEN_REF_REDACTED : ref
}

/**
 * Reports configured-or-not per ref without reading any token value: env
 * refs check presence (set and non-whitespace) in env only, file refs
 * check lstat regular-file, owner (when getuid is available), and exact
 * mode bits (default 0600) with no open and no read. Invalid refs report
 * configured:false with invalid:true and kind:null; a literal-looking
 * invalid ref is redacted rather than echoed. An invalid expectedMode
 * fails closed (every file ref reports configured:false). Never throws.
 */
export function configuredRefStatus(
  refs: readonly string[],
  env?: NodeJS.ProcessEnv,
  opts?: ConfiguredRefStatusOptions,
): ConfiguredTokenRefStatus[] {
  const sourceEnv = env ?? process.env
  const expectedMode = opts?.expectedMode ?? TOKEN_FILE_DEFAULT_MODE
  const expectedModeValid = isValidExpectedMode(expectedMode)
  const deps = opts?.fs ?? {}
  const lstatSync = deps.lstatSync ?? ((p: string): TokenStatLike => nodeLstatSync(p))
  const getuid = resolveGetuid(deps)

  const out: ConfiguredTokenRefStatus[] = []
  for (const ref of refs) {
    if (typeof ref !== "string") {
      out.push({ ref: TOKEN_REF_REDACTED, kind: null, configured: false, invalid: true })
      continue
    }
    let resolved: TokenRef
    try {
      resolved = resolveTokenRef(ref, sourceEnv)
    } catch {
      out.push({ ref: configuredStatusRef(ref), kind: null, configured: false, invalid: true })
      continue
    }
    if (resolved.kind === "env") {
      const value = sourceEnv[resolved.name]
      out.push({ ref, kind: "env", configured: value !== undefined && value.trim() !== "" })
      continue
    }
    let configured = false
    if (expectedModeValid) {
      try {
        const stat = lstatSync(resolved.path)
        configured = checkTokenStat(stat, expectedMode, getuid) === undefined
      } catch {
        configured = false
      }
    }
    out.push({ ref, kind: "file", configured })
  }
  return out
}
