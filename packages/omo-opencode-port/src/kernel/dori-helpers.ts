import { randomUUID } from "node:crypto"
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { hostname as osHostname } from "node:os"
import { dirname } from "node:path"

// Kernel Wave-0 helpers for the dori microliths (DORI-COMPAT-PLAN sections
// 2.3 kernel row and 3.1): one SDK error dialect, atomic JSON/JSONL writers,
// first-close-wins JSONL append, and pid/host/time loop locks. No tool claims.
// The core functions are synchronous (teams/daemon file-store precedent, and
// exclusive lock creation is simplest without an await gap); each has an
// Async wrapper for async tool handlers. Sync results also work under await.

export const DORI_SDK_ERROR_KINDS = ["usage", "not_found", "busy", "wrong_state", "outcome_unknown"] as const

export type DoriSdkErrorKind = (typeof DORI_SDK_ERROR_KINDS)[number]

export interface DoriSdkErrorOptions {
  hint?: string
  retryable?: boolean
  code?: string
  details?: unknown
}

export interface DoriSdkErrorShape {
  kind: DoriSdkErrorKind
  code: string
  message: string
  hint: string
  retryable: boolean
  details?: unknown
}

const DEFAULT_HINTS: Record<DoriSdkErrorKind, string> = {
  usage: "Check the arguments and call again with corrected input.",
  not_found: "Check the id or path exists, then try again.",
  busy: "Wait for the current holder to finish, then retry.",
  wrong_state: "Check the current state and finish or undo the blocking step first.",
  outcome_unknown: "Verify whether the effect already happened before retrying; do not retry blindly.",
}

const DEFAULT_RETRYABLE: Record<DoriSdkErrorKind, boolean> = {
  usage: false,
  not_found: false,
  busy: true,
  wrong_state: false,
  outcome_unknown: false,
}

const DEFAULT_MESSAGES: Record<DoriSdkErrorKind, string> = {
  usage: "invalid usage",
  not_found: "not found",
  busy: "busy",
  wrong_state: "wrong state",
  outcome_unknown: "outcome unknown",
}

function isKind(value: unknown): value is DoriSdkErrorKind {
  return typeof value === "string" && (DORI_SDK_ERROR_KINDS as readonly string[]).includes(value)
}

function nonEmpty(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== "" ? value : fallback
}

/**
 * The one SDK error dialect for new microliths: a kind taxonomy
 * (usage/not_found/busy/wrong_state/outcome_unknown), a precise code
 * (defaults to the kind), a non-empty hint, and a retryable flag.
 * outcome_unknown is never retryable by default: the caller must verify
 * whether the effect already happened before trying again.
 */
export class DoriSdkError extends Error {
  readonly kind: DoriSdkErrorKind
  readonly code: string
  readonly hint: string
  readonly retryable: boolean
  readonly details?: unknown

  constructor(kind: DoriSdkErrorKind, message?: string, options: DoriSdkErrorOptions = {}) {
    const safeKind: DoriSdkErrorKind = isKind(kind) ? kind : "usage"
    super(nonEmpty(message, DEFAULT_MESSAGES[safeKind]))
    this.name = "DoriSdkError"
    Object.setPrototypeOf(this, DoriSdkError.prototype)
    this.kind = safeKind
    this.code = nonEmpty(options.code, safeKind)
    this.hint = nonEmpty(options.hint, DEFAULT_HINTS[safeKind])
    this.retryable = options.retryable ?? DEFAULT_RETRYABLE[safeKind]
    if (options.details !== undefined) this.details = options.details
  }

  toJSON(): DoriSdkErrorShape {
    return {
      kind: this.kind,
      code: this.code,
      message: this.message,
      hint: this.hint,
      retryable: this.retryable,
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorCode(err: unknown): string | undefined {
  if (!isRecord(err)) return undefined
  return typeof err.code === "string" ? err.code : undefined
}

function usageError(path: string, detail: string): DoriSdkError {
  return new DoriSdkError("usage", `value for ${path} is not JSON-serializable: ${detail}`, {
    hint: "Pass a JSON-serializable value without circular references.",
  })
}

// Fast cycle pre-check: JSON.stringify on a cyclic graph is engine-dependent
// and can be very slow, so refuse cycles (and bigint leaves) up front with
// the dialect error. Shared references that are not ancestors stay allowed,
// matching JSON.stringify semantics.
function assertSerializable(value: unknown, path: string): void {
  const ancestors = new Set<object>()
  const visit = (current: unknown): void => {
    if (current === null || typeof current !== "object") {
      if (typeof current === "bigint") throw usageError(path, "bigint has no JSON representation")
      return
    }
    if (ancestors.has(current)) throw usageError(path, "circular reference")
    ancestors.add(current)
    try {
      if (Array.isArray(current)) {
        for (const item of current) visit(item)
      } else {
        for (const item of Object.values(current)) visit(item)
      }
    } finally {
      ancestors.delete(current)
    }
  }
  visit(value)
}

function serializeJson(value: unknown, path: string): string {
  assertSerializable(value, path)
  let text: string | undefined
  try {
    text = JSON.stringify(value, null, 2)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new DoriSdkError("usage", `value for ${path} is not JSON-serializable: ${detail}`, {
      hint: "Pass a JSON-serializable value without circular references.",
    })
  }
  if (text === undefined) {
    throw new DoriSdkError("usage", `value for ${path} is not JSON-serializable`, {
      hint: "Pass a JSON-serializable value.",
    })
  }
  return text
}

// ---------------------------------------------------------------------------
// Atomic JSON write and tolerant reads
// ---------------------------------------------------------------------------

export interface AtomicWriteJsonOptions {
  /** File mode applied before the rename (for example 0o600 for secrets-adjacent state). */
  mode?: number
}

/**
 * Writes JSON to a temp file in the same directory, fsyncs it, then renames
 * over the target. The parent directory is created recursively. On failure
 * the temp file is removed and the previous target (if any) is untouched.
 */
export function atomicWriteJson(path: string, value: unknown, opts: AtomicWriteJsonOptions = {}): void {
  if (typeof path !== "string" || path.trim() === "") {
    throw new DoriSdkError("usage", "atomicWriteJson requires a non-empty path", {
      hint: "Pass the target file path.",
    })
  }
  const content = `${serializeJson(value, path)}\n`
  const mode = opts.mode ?? 0o644
  mkdirSync(dirname(path), { recursive: true })
  const tmpPath = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    const fd = openSync(tmpPath, "w", mode)
    try {
      writeFileSync(fd, content, "utf8")
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    chmodSync(tmpPath, mode)
    renameSync(tmpPath, path)
  } catch (err) {
    rmSync(tmpPath, { force: true })
    throw err
  }
}

export async function atomicWriteJsonAsync(path: string, value: unknown, opts?: AtomicWriteJsonOptions): Promise<void> {
  atomicWriteJson(path, value, opts)
}

/** Tolerant JSON reader: returns undefined for a missing, unreadable, empty, or corrupt file. Never throws. */
export function readJsonSafe<T>(path: string): T | undefined {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return undefined
  }
  if (text.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed as T
  } catch {
    return undefined
  }
}

export async function readJsonSafeAsync<T>(path: string): Promise<T | undefined> {
  return readJsonSafe<T>(path)
}

/**
 * writeJsonSafe wrapper over atomicWriteJson: returns true when the value
 * was written and false on any serialization or filesystem failure. Never
 * throws; a failed write leaves the previous target untouched.
 */
export function writeJsonSafe(path: string, value: unknown, opts?: AtomicWriteJsonOptions): boolean {
  try {
    atomicWriteJson(path, value, opts)
    return true
  } catch {
    return false
  }
}

export async function writeJsonSafeAsync(path: string, value: unknown, opts?: AtomicWriteJsonOptions): Promise<boolean> {
  return writeJsonSafe(path, value, opts)
}

// ---------------------------------------------------------------------------
// Append-only JSONL with first-close-wins dedupe
// ---------------------------------------------------------------------------

export interface AppendJsonlOptions {
  /** Field whose value identifies the record. The first record for a key wins. */
  keyField?: string
  mode?: number
}

export interface AppendJsonlResult<T> {
  appended: boolean
  record: T
  /** The record already stored for this key, present only when appended is false. */
  existing?: T
}

function keyOf(record: unknown, keyField: string | undefined): string | undefined {
  if (keyField === undefined || !isRecord(record)) return undefined
  if (!(keyField in record)) return undefined
  const value = record[keyField]
  if (value === undefined) return undefined
  let text: string | undefined
  try {
    text = JSON.stringify(value)
  } catch {
    text = undefined
  }
  return text ?? String(value)
}

/** Pure first-close-wins dedupe: keeps the first record per key, in order. Records without the key are kept as-is. */
export function dedupeFirstCloseWins<T>(records: readonly T[], keyField?: string): T[] {
  if (keyField === undefined) return [...records]
  const seen = new Set<string>()
  const out: T[] = []
  for (const record of records) {
    const key = keyOf(record, keyField)
    if (key !== undefined) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    out.push(record)
  }
  return out
}

function parseJsonlText<T>(text: string | undefined): T[] {
  if (text === undefined || text === "") return []
  const out: T[] = []
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed === "") continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      out.push(parsed as T)
    } catch {
      continue
    }
  }
  return out
}

function readTextSafe(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/**
 * Reads a JSONL file tolerantly (missing file gives [], corrupt lines are
 * skipped) and applies first-close-wins dedupe by keyField when given.
 */
export function readJsonlFirstCloseWins<T>(path: string, keyFieldOrOpts?: string | AppendJsonlOptions): T[] {
  const keyField = typeof keyFieldOrOpts === "string" ? keyFieldOrOpts : keyFieldOrOpts?.keyField
  return dedupeFirstCloseWins(parseJsonlText<T>(readTextSafe(path)), keyField)
}

export async function readJsonlFirstCloseWinsAsync<T>(
  path: string,
  keyFieldOrOpts?: string | AppendJsonlOptions,
): Promise<T[]> {
  return readJsonlFirstCloseWins<T>(path, keyFieldOrOpts)
}

/**
 * Append-only JSONL writer with first-close-wins semantics. When keyField is
 * given and a record with the same key already exists in the file, nothing
 * is appended and the stored first record is returned as existing. The
 * append itself never rewrites earlier lines; readJsonlFirstCloseWins is
 * the authority when concurrent writers raced past the check.
 */
export function appendJsonlFirstCloseWins<T>(
  path: string,
  record: T,
  keyFieldOrOpts?: string | AppendJsonlOptions,
): AppendJsonlResult<T> {
  if (typeof path !== "string" || path.trim() === "") {
    throw new DoriSdkError("usage", "appendJsonlFirstCloseWins requires a non-empty path", {
      hint: "Pass the target JSONL file path.",
    })
  }
  const opts: AppendJsonlOptions =
    typeof keyFieldOrOpts === "string" ? { keyField: keyFieldOrOpts } : (keyFieldOrOpts ?? {})
  assertSerializable(record, path)
  let line: string | undefined
  try {
    line = JSON.stringify(record)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new DoriSdkError("usage", `record for ${path} is not JSON-serializable: ${detail}`, {
      hint: "Pass a JSON-serializable record without circular references.",
    })
  }
  if (line === undefined) {
    throw new DoriSdkError("usage", `record for ${path} is not JSON-serializable`, {
      hint: "Pass a JSON-serializable record.",
    })
  }

  const existingText = readTextSafe(path)
  const parsed = parseJsonlText<T>(existingText)
  const key = keyOf(record, opts.keyField)
  if (key !== undefined) {
    const winner = parsed.find((entry) => keyOf(entry, opts.keyField) === key)
    if (winner !== undefined) return { appended: false, record, existing: winner }
  }

  mkdirSync(dirname(path), { recursive: true })
  const prefix = existingText !== undefined && existingText !== "" && !existingText.endsWith("\n") ? "\n" : ""
  const fd = openSync(path, "a", opts.mode ?? 0o644)
  try {
    writeSync(fd, `${prefix}${line}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  return { appended: true, record }
}

export async function appendJsonlFirstCloseWinsAsync<T>(
  path: string,
  record: T,
  keyFieldOrOpts?: string | AppendJsonlOptions,
): Promise<AppendJsonlResult<T>> {
  return appendJsonlFirstCloseWins(path, record, keyFieldOrOpts)
}

// ---------------------------------------------------------------------------
// Loop locks: pid/host/time files with stale takeover
// ---------------------------------------------------------------------------

export interface LoopLockHolder {
  pid: number
  hostname: string
  /** Epoch milliseconds when the lock was taken (from the injected now clock). */
  acquiredAt: number
  token: string
}

export interface LoopLockOptions {
  /** A holder older than this many milliseconds (strictly greater) may be taken over. */
  staleMs: number
  now?: () => number
  pid?: number
  hostname?: string
}

export interface LoopLock {
  holder: LoopLockHolder
  lockPath: string
  /** Alias of lockPath. */
  path: string
  /** Removes the lock only when this handle still owns it. Returns false otherwise. */
  release(): boolean
}

function holderTime(raw: Record<string, unknown>): number | undefined {
  const acquiredAt = raw["acquiredAt"]
  if (typeof acquiredAt === "number" && Number.isFinite(acquiredAt)) return acquiredAt
  for (const field of ["at", "time", "takenAt"] as const) {
    const value = raw[field]
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

function parseLockHolder(text: string): LoopLockHolder | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const acquiredAt = holderTime(parsed)
  if (acquiredAt === undefined) return undefined
  const pidValue = parsed["pid"]
  const hostValue = parsed["hostname"] ?? parsed["host"]
  return {
    pid: typeof pidValue === "number" && Number.isFinite(pidValue) ? pidValue : -1,
    hostname: typeof hostValue === "string" && hostValue !== "" ? hostValue : "unknown",
    acquiredAt,
    token: typeof parsed["token"] === "string" ? parsed["token"] : "",
  }
}

/** A holder is stale only when its age is strictly greater than staleMs. */
export function isStaleLoopLockHolder(holder: LoopLockHolder, nowMs: number, staleMs: number): boolean {
  return nowMs - holder.acquiredAt > staleMs
}

function describeHolder(holder: LoopLockHolder): string {
  const when = Number.isFinite(holder.acquiredAt) ? new Date(holder.acquiredAt).toISOString() : "unknown time"
  return `pid ${holder.pid} on ${holder.hostname} since ${when}`
}

function busyLockError(lockPath: string, holder: LoopLockHolder | undefined): DoriSdkError {
  const who = holder !== undefined ? describeHolder(holder) : "an unknown holder"
  return new DoriSdkError("busy", `loop lock ${lockPath} is held by ${who}`, {
    hint: `Wait for the holder (${who}) to finish or exit, then retry.`,
    details: { lockPath, ...(holder !== undefined ? { holder } : {}) },
  })
}

/**
 * Takes an exclusive pid/host/time lock file. Contention refuses with a
 * busy DoriSdkError naming the holder. A holder older than staleMs (by the
 * injected now clock), or a corrupt lock file, is taken over. The returned
 * release removes the file only while this handle still owns it, so a
 * taken-over former holder cannot delete the new owner's lock.
 */
export function acquireLoopLock(lockPath: string, options: LoopLockOptions): LoopLock {
  if (typeof lockPath !== "string" || lockPath.trim() === "") {
    throw new DoriSdkError("usage", "acquireLoopLock requires a non-empty lock path", {
      hint: "Pass the lock file path.",
    })
  }
  const staleMs = options?.staleMs
  if (typeof staleMs !== "number" || !Number.isFinite(staleMs) || staleMs < 0) {
    throw new DoriSdkError("usage", `acquireLoopLock requires a finite staleMs >= 0, got ${String(staleMs)}`, {
      hint: "Pass staleMs as a non-negative number of milliseconds.",
    })
  }
  const now = options.now ?? Date.now
  const pid = options.pid ?? process.pid
  const hostnameValue = options.hostname ?? osHostname()
  const holder: LoopLockHolder = { pid, hostname: hostnameValue, acquiredAt: now(), token: randomUUID() }
  const content = `${JSON.stringify({ ...holder, at: new Date(holder.acquiredAt).toISOString() })}\n`

  mkdirSync(dirname(lockPath), { recursive: true })

  let lastHolder: LoopLockHolder | undefined
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      writeFileSync(lockPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" })
      return {
        holder,
        lockPath,
        path: lockPath,
        release(): boolean {
          const current = readTextSafe(lockPath)
          if (current === undefined) return false
          const currentHolder = parseLockHolder(current)
          if (currentHolder === undefined || currentHolder.token !== holder.token) return false
          rmSync(lockPath, { force: true })
          return true
        },
      }
    } catch (err) {
      if (errorCode(err) !== "EEXIST") throw err
    }

    const observedText = readTextSafe(lockPath)
    if (observedText === undefined) continue
    const observed = parseLockHolder(observedText)
    lastHolder = observed

    if (observed === undefined || isStaleLoopLockHolder(observed, now(), staleMs)) {
      // Stale or corrupt: take over only if the file still holds what we read.
      const reread = readTextSafe(lockPath)
      if (reread === undefined) continue
      if (reread !== observedText) continue
      rmSync(lockPath, { force: true })
      continue
    }

    throw busyLockError(lockPath, observed)
  }

  throw busyLockError(lockPath, lastHolder)
}

export async function acquireLoopLockAsync(lockPath: string, options: LoopLockOptions): Promise<LoopLock> {
  return acquireLoopLock(lockPath, options)
}
