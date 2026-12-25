import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as edSign,
  verify as edVerify,
} from "node:crypto"
import { join } from "node:path"
import {
  appendJsonlFirstCloseWins,
  DoriSdkError,
  readJsonlFirstCloseWins,
} from "../kernel/dori-helpers.ts"

// Bunshin pure core (DORI-COMPAT-PLAN sections 2.5 bunshin row, 5 K7, 7 W6):
// Ed25519 capability tokens plus an append-only per-task step journal.
// This module registers no tools and no microlith. The bunshin feature lane
// consumes it and decides where the journal dir lives (a dataDir subdir is
// the kernel convention; this module never resolves an agent dir itself).
//
// Capability tokens: token = base64url(canonical JSON payload) + "." +
// base64url(Ed25519 signature over the payload segment string). The signer
// canonicalizes (sorted keys) at mint time, so payloads that differ only in
// key insertion order mint identical tokens. Verification checks the
// signature over the payload segment exactly as presented, then expiry,
// then scope. Private keys are never stored, logged, or returned by this
// module beyond the generateCapabilityKeyPair return value, which exists
// solely for the mint caller (the key custodian) to keep.
//
// Step journal: recordStep is first-write-wins per (taskId, stepId). A step
// recorded as indeterminate replays as that recorded entry forever. This
// module has no executor and replay never re-runs anything; the caller that
// owns execution must treat a replayed indeterminate entry as "outcome
// unknown, do not re-run". Results inline in the journal only when their
// JSON encoding is at most MAX_INLINE_RESULT_BYTES; larger results are the
// caller's job to spill to a file and record as a fileRef string result.

export const MAX_INLINE_RESULT_BYTES = 65536

// ---------------------------------------------------------------------------
// Capability tokens
// ---------------------------------------------------------------------------

export interface CapabilityPayload {
  sub: string
  scope: string[]
  /** Epoch milliseconds. A token is expired when now >= exp. */
  exp: number
  taskId?: string
  jti: string
}

/** Mint input: every CapabilityPayload field except jti, which is optional. */
export interface CapabilityMintInput extends Omit<CapabilityPayload, "jti"> {
  jti?: string
}

export interface CapabilityKeyPair {
  publicKeyPem: string
  privateKeyPem: string
}

export interface MintCapabilityOptions {
  /** Epoch ms, or a clock function. Defaults to Date.now. */
  now?: number | (() => number)
  /** When set, exp is derived as now + ttlMs and overrides payload.exp. */
  ttlMs?: number
}

export interface MintCapabilityResult {
  token: string
  payload: CapabilityPayload
}

export interface VerifyCapabilityOptions {
  /** Epoch ms, or a clock function. Defaults to Date.now. */
  now?: number | (() => number)
  /** Every entry must appear in payload.scope. */
  requiredScope?: readonly string[]
}

export type CapabilityVerifyFailureReason = "bad_signature" | "expired" | "out_of_scope" | "malformed"

export type CapabilityVerifyResult =
  | { ok: true; payload: CapabilityPayload }
  | { ok: false; reason: CapabilityVerifyFailureReason; error: string }

const PAYLOAD_FIELDS = new Set(["sub", "scope", "exp", "taskId", "jti"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function usageError(message: string, hint: string): DoriSdkError {
  return new DoriSdkError("usage", message, { hint, code: "bunshin_capability_usage" })
}

function resolveNow(now: number | (() => number) | undefined): number {
  if (now === undefined) return Date.now()
  return typeof now === "function" ? now() : now
}

function canonicalEncode(value: unknown): string {
  const seen = new Set<object>()
  const encode = (current: unknown): string => {
    if (current === null) return "null"
    switch (typeof current) {
      case "string":
        return JSON.stringify(current)
      case "boolean":
        return current ? "true" : "false"
      case "number":
        if (!Number.isFinite(current)) {
          throw usageError("canonical JSON cannot encode a non-finite number", "Pass finite numbers only.")
        }
        return JSON.stringify(current)
      case "object": {
        if (seen.has(current)) {
          throw usageError("canonical JSON cannot encode a circular value", "Pass an acyclic value.")
        }
        seen.add(current)
        try {
          if (Array.isArray(current)) return `[${current.map(encode).join(",")}]`
          const record = current as Record<string, unknown>
          const parts: string[] = []
          for (const key of Object.keys(record).sort()) {
            const field = record[key]
            if (field === undefined) continue
            parts.push(`${JSON.stringify(key)}:${encode(field)}`)
          }
          return `{${parts.join(",")}}`
        } finally {
          seen.delete(current)
        }
      }
      default:
        throw usageError(`canonical JSON cannot encode ${typeof current}`, "Pass JSON-serializable values only.")
    }
  }
  return encode(value)
}

/**
 * Canonical JSON for a capability payload: object keys sorted, undefined
 * fields skipped. Pure; performs no shape validation (mint and parse do).
 */
export function canonicalCapabilityJson(payload: CapabilityPayload): string {
  return canonicalEncode(payload)
}

function validateScope(scope: unknown): string[] {
  if (!Array.isArray(scope) || scope.some((entry) => typeof entry !== "string" || entry === "")) {
    throw usageError("capability scope must be an array of non-empty strings", "Pass scope as an array of non-empty strings.")
  }
  return [...scope]
}

function validatePayloadFields(record: Record<string, unknown>): CapabilityPayload {
  for (const key of Object.keys(record)) {
    if (!PAYLOAD_FIELDS.has(key)) {
      throw usageError(`capability payload has unknown field ${JSON.stringify(key)}`, "Mint payloads with only sub, scope, exp, taskId, and jti.")
    }
  }
  const sub = record["sub"]
  if (typeof sub !== "string" || sub === "") {
    throw usageError("capability payload sub must be a non-empty string", "Pass a non-empty sub.")
  }
  const scope = validateScope(record["scope"])
  const exp = record["exp"]
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    throw usageError("capability payload exp must be a finite number (epoch ms)", "Pass exp as epoch milliseconds, or set ttlMs at mint time.")
  }
  const jti = record["jti"]
  if (typeof jti !== "string" || jti === "") {
    throw usageError("capability payload jti must be a non-empty string", "Pass a non-empty jti, or omit it so mint generates one.")
  }
  const taskId = record["taskId"]
  if (taskId !== undefined && (typeof taskId !== "string" || taskId === "")) {
    throw usageError("capability payload taskId must be a non-empty string when present", "Pass a non-empty taskId, or omit it.")
  }
  return {
    sub,
    scope,
    exp,
    ...(taskId !== undefined ? { taskId: taskId as string } : {}),
    jti,
  }
}

function decodeBase64UrlStrict(segment: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return undefined
  const decoded = Buffer.from(segment, "base64url")
  if (decoded.toString("base64url") !== segment) return undefined
  return decoded
}

/**
 * Generates an Ed25519 key pair as PEM strings (SPKI public, PKCS8 private).
 * The private PEM stays with the caller/custodian: this module never stores
 * it, and the only intended holder is whoever mints capabilities.
 */
export function generateCapabilityKeyPair(): CapabilityKeyPair {
  const pair = generateKeyPairSync("ed25519")
  const publicKeyPem = pair.publicKey.export({ format: "pem", type: "spki" })
  const privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" })
  if (typeof publicKeyPem !== "string" || typeof privateKeyPem !== "string") {
    throw usageError("generated Ed25519 key pair did not export as PEM strings", "Retry key generation.")
  }
  return { publicKeyPem, privateKeyPem }
}

/**
 * Mints a capability token: base64url(canonical JSON payload) + "." +
 * base64url(Ed25519 signature over the payload segment). jti is generated
 * with crypto.randomUUID when absent from the input. When opts.ttlMs is
 * set, exp is now + ttlMs and overrides payload.exp. Throws DoriSdkError
 * (kind usage) on an unusable private key or an invalid payload; error
 * messages never carry key material.
 */
export function mintCapability(
  privateKeyPem: string,
  payload: CapabilityMintInput,
  opts: MintCapabilityOptions = {},
): MintCapabilityResult {
  if (!isRecord(payload)) {
    throw usageError("mintCapability requires a payload object", "Pass { sub, scope, exp, taskId?, jti? }.")
  }
  for (const key of Object.keys(payload)) {
    if (!PAYLOAD_FIELDS.has(key)) {
      throw usageError(`capability payload has unknown field ${JSON.stringify(key)}`, "Mint payloads with only sub, scope, exp, taskId, and jti.")
    }
  }
  const now = resolveNow(opts.now)
  if (!Number.isFinite(now)) {
    throw usageError("mintCapability now must resolve to a finite epoch-ms number", "Pass now as epoch milliseconds or a clock returning them.")
  }
  let exp = payload.exp
  if (opts.ttlMs !== undefined) {
    if (typeof opts.ttlMs !== "number" || !Number.isFinite(opts.ttlMs)) {
      throw usageError("mintCapability ttlMs must be a finite number", "Pass ttlMs as finite milliseconds, or omit it.")
    }
    exp = now + opts.ttlMs
  }
  const full: Record<string, unknown> = {
    sub: payload.sub,
    scope: payload.scope,
    exp,
    ...(payload.taskId !== undefined ? { taskId: payload.taskId } : {}),
    jti: payload.jti ?? randomUUID(),
  }
  const validated = validatePayloadFields(full)
  let privateKey
  try {
    privateKey = createPrivateKey(privateKeyPem)
  } catch {
    throw usageError("mintCapability private key is not a usable Ed25519 PEM private key", "Pass the privateKeyPem returned by generateCapabilityKeyPair.")
  }
  const payloadSegment = Buffer.from(canonicalCapabilityJson(validated), "utf8").toString("base64url")
  const signature = edSign(null, Buffer.from(payloadSegment, "utf8"), privateKey).toString("base64url")
  return { token: `${payloadSegment}.${signature}`, payload: validated }
}

/**
 * Parses a capability token into its payload and signature segment (the
 * base64url signature string after the dot). Throws DoriSdkError (kind
 * usage) on any structural problem: not exactly two base64url segments,
 * invalid JSON, a non-object payload, or missing/invalid fields.
 */
export function parseCapabilityToken(token: string): { payload: CapabilityPayload; signature: string } {
  if (typeof token !== "string" || token === "") {
    throw usageError("capability token must be a non-empty string", "Pass a token minted by mintCapability.")
  }
  const parts = token.split(".")
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
    throw usageError("capability token must have exactly two non-empty segments", "Pass a token of the form payload.signature.")
  }
  const payloadSegment = parts[0] as string
  const signature = parts[1] as string
  const payloadBytes = decodeBase64UrlStrict(payloadSegment)
  if (payloadBytes === undefined) {
    throw usageError("capability token payload segment is not canonical base64url", "Pass a token minted by mintCapability.")
  }
  if (decodeBase64UrlStrict(signature) === undefined) {
    throw usageError("capability token signature segment is not canonical base64url", "Pass a token minted by mintCapability.")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(payloadBytes.toString("utf8")) as unknown
  } catch {
    throw usageError("capability token payload segment is not valid JSON", "Pass a token minted by mintCapability.")
  }
  if (!isRecord(parsed)) {
    throw usageError("capability token payload must be a JSON object", "Pass a token minted by mintCapability.")
  }
  return { payload: validatePayloadFields(parsed), signature }
}

/**
 * Verifies a capability token against a public key. Check order: malformed
 * (structure, encoding, JSON, fields, unusable public key), then
 * bad_signature (Ed25519 verify over the payload segment as presented),
 * then expired (exp <= now), then out_of_scope (a requiredScope entry is
 * absent from payload.scope). Never throws for token problems.
 */
export function verifyCapability(
  publicKeyPem: string,
  token: string,
  opts: VerifyCapabilityOptions = {},
): CapabilityVerifyResult {
  const fail = (reason: CapabilityVerifyFailureReason, error: string): CapabilityVerifyResult => ({ ok: false, reason, error })
  let parsed: { payload: CapabilityPayload; signature: string }
  let payloadSegment: string
  try {
    parsed = parseCapabilityToken(token)
    payloadSegment = (token.split(".")[0] as string)
  } catch (err) {
    return fail("malformed", err instanceof Error ? err.message : "malformed capability token")
  }
  let publicKey
  try {
    publicKey = createPublicKey(publicKeyPem)
  } catch {
    return fail("malformed", "capability public key is not a usable PEM public key")
  }
  const signatureBytes = Buffer.from(parsed.signature, "base64url")
  if (signatureBytes.length !== 64) {
    return fail("bad_signature", "capability signature is not 64 bytes")
  }
  let valid = false
  try {
    valid = edVerify(null, Buffer.from(payloadSegment, "utf8"), publicKey, signatureBytes)
  } catch {
    valid = false
  }
  if (!valid) return fail("bad_signature", "capability signature does not verify")
  const now = resolveNow(opts.now)
  if (!Number.isFinite(now)) return fail("malformed", "verifyCapability now must resolve to a finite epoch-ms number")
  if (parsed.payload.exp <= now) return fail("expired", "capability token is expired")
  for (const required of opts.requiredScope ?? []) {
    if (!parsed.payload.scope.includes(required)) {
      return fail("out_of_scope", `capability token scope does not include required scope ${JSON.stringify(required)}`)
    }
  }
  return { ok: true, payload: parsed.payload }
}

// ---------------------------------------------------------------------------
// Step journal
// ---------------------------------------------------------------------------

export type StepStatus = "completed" | "indeterminate" | "failed"

export interface StepRecord {
  taskId: string
  stepId: string
  status: StepStatus
  result?: unknown
  error?: string
  /** Epoch ms when the step outcome was recorded. */
  at: number
}

export interface StepRecordInput {
  status: StepStatus
  result?: unknown
  error?: string
  at?: number
}

export interface RecordStepResult {
  appended: boolean
  /** The stored entry: the newly appended one, or the first-write winner on conflict. */
  entry: StepRecord
  /** The first-write winner, present only when appended is false. */
  existing?: StepRecord
}

/**
 * taskId/stepId grammar: 1-128 chars, starts alphanumeric, then
 * alphanumerics, dot, underscore, or hyphen. No path separators and no
 * leading dot, so join(dir, `${taskId}.jsonl`) cannot escape the journal
 * dir and ".." / "../x" style traversal is refused before any file access.
 */
const STEP_JOURNAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function isStepJournalId(value: unknown): value is string {
  return typeof value === "string" && STEP_JOURNAL_ID.test(value)
}

function assertStepJournalId(value: unknown, field: "taskId" | "stepId"): string {
  if (!isStepJournalId(value)) {
    throw new DoriSdkError("usage", `${field} must match the slug grammar (starts alphanumeric; then alphanumerics, dot, underscore, hyphen; max 128 chars)`, {
      hint: "Pass a slug id without path separators or a leading dot.",
      code: "bunshin_step_id_usage",
    })
  }
  return value
}

const STEP_STATUSES = new Set(["completed", "indeterminate", "failed"])

function isStepRecord(value: unknown): value is StepRecord {
  if (!isRecord(value)) return false
  return (
    isStepJournalId(value["taskId"]) &&
    isStepJournalId(value["stepId"]) &&
    typeof value["status"] === "string" &&
    STEP_STATUSES.has(value["status"]) &&
    typeof value["at"] === "number" &&
    Number.isFinite(value["at"]) &&
    (value["error"] === undefined || typeof value["error"] === "string")
  )
}

/**
 * Byte length of the JSON encoding of entry.result (0 when result is
 * absent). Compare against MAX_INLINE_RESULT_BYTES: inline results are
 * kept in the journal at or below the cap; above it the caller stores the
 * payload to a file and records a fileRef string as the result instead.
 */
export function inlineResultSize(entry: { result?: unknown }): number {
  const result = entry?.result
  if (result === undefined) return 0
  const text = JSON.stringify(result) as string | undefined
  if (text === undefined) return 0
  return Buffer.byteLength(text, "utf8")
}

/** True when entry.result fits the inline cap (see inlineResultSize). */
export function isInlineStepResult(entry: { result?: unknown }): boolean {
  return inlineResultSize(entry) <= MAX_INLINE_RESULT_BYTES
}

/**
 * Append-only per-task step journal: one `<dir>/<taskId>.jsonl` file per
 * task, appended through appendJsonlFirstCloseWins keyed by stepId.
 * recordStep is first-write-wins; replayStep and readTask are pure reads.
 * Replay returns the recorded entry as-is, including indeterminate entries:
 * this journal has no executor and never re-runs a step.
 */
export class StepJournal {
  readonly dir: string

  constructor(dir: string) {
    if (typeof dir !== "string" || dir.trim() === "") {
      throw new DoriSdkError("usage", "StepJournal requires a non-empty journal dir", {
        hint: "Pass the journal directory (for example a bunshin subdir of the data dir).",
        code: "bunshin_journal_usage",
      })
    }
    this.dir = dir
  }

  private pathFor(taskId: string): string {
    return join(this.dir, `${taskId}.jsonl`)
  }

  /**
   * Records a step outcome, first-write-wins per stepId within the task.
   * On conflict nothing is appended: appended is false, existing is the
   * stored first entry, and entry is that same stored winner. Throws
   * DoriSdkError (kind usage) on invalid ids, status, at, or error type,
   * and on a non-JSON-serializable result.
   */
  recordStep(taskId: string, stepId: string, input: StepRecordInput): RecordStepResult {
    const validTaskId = assertStepJournalId(taskId, "taskId")
    const validStepId = assertStepJournalId(stepId, "stepId")
    if (!isRecord(input)) {
      throw new DoriSdkError("usage", "recordStep requires an input object with a status", {
        hint: "Pass { status, result?, error?, at? }.",
        code: "bunshin_journal_usage",
      })
    }
    const status = input["status"]
    if (typeof status !== "string" || !STEP_STATUSES.has(status)) {
      throw new DoriSdkError("usage", "recordStep status must be completed, indeterminate, or failed", {
        hint: "Pass one of the three step statuses.",
        code: "bunshin_journal_usage",
      })
    }
    const at = input["at"] ?? Date.now()
    if (typeof at !== "number" || !Number.isFinite(at)) {
      throw new DoriSdkError("usage", "recordStep at must be a finite epoch-ms number", {
        hint: "Pass at as epoch milliseconds, or omit it.",
        code: "bunshin_journal_usage",
      })
    }
    const error = input["error"]
    if (error !== undefined && typeof error !== "string") {
      throw new DoriSdkError("usage", "recordStep error must be a string when present", {
        hint: "Pass the error message as a string, or omit it.",
        code: "bunshin_journal_usage",
      })
    }
    const result = input["result"]
    const entry: StepRecord = {
      taskId: validTaskId,
      stepId: validStepId,
      status: status as StepStatus,
      ...(result !== undefined ? { result } : {}),
      ...(error !== undefined ? { error } : {}),
      at,
    }
    const appended = appendJsonlFirstCloseWins<StepRecord>(this.pathFor(validTaskId), entry, { keyField: "stepId" })
    if (appended.appended) return { appended: true, entry: appended.record }
    const existing = appended.existing ?? appended.record
    return { appended: false, entry: existing, existing }
  }

  /** All recorded steps for a task in append order (first-write-wins deduped). Missing task file gives []. */
  readTask(taskId: string): StepRecord[] {
    const validTaskId = assertStepJournalId(taskId, "taskId")
    return readJsonlFirstCloseWins<StepRecord>(this.pathFor(validTaskId), "stepId").filter(isStepRecord)
  }

  /**
   * The recorded entry for one step, exactly as stored, or undefined when
   * the step was never recorded. An indeterminate entry replays as
   * indeterminate; the journal never re-runs the step.
   */
  replayStep(taskId: string, stepId: string): StepRecord | undefined {
    const validTaskId = assertStepJournalId(taskId, "taskId")
    const validStepId = assertStepJournalId(stepId, "stepId")
    return this.readTask(validTaskId).find((entry) => entry.stepId === validStepId)
  }
}

/** Factory twin of the StepJournal constructor. */
export function createStepJournal(dir: string): StepJournal {
  return new StepJournal(dir)
}
