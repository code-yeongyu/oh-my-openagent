import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AcquireRefusal } from "./release/acquire.ts"

// How the device-service setup that `omo login` hands to a detached `omo remote enable` ended (omo#15672). The child
// writes `started` with its pid, then its result; nothing else in this process tree sees its output or exit status. The
// record holds closed tokens, this module's fixed text and a timestamp, never a command's output, an error's text or a
// credential: every token is checked against its closed set on write and on read, and an unknown one reads as generic.

/** The adopted identity the device service keeps in its state dir; a sign-out erases it, nothing else does. */
export const DEVICE_IDENTITY_FILE = "device-identity.json"

const RECORD_FILE = "background-setup.json"

// The installer's reasons a record may carry: every release refusal, and install-service's own outcome reasons. Any other
// value, on write or on read, is `other`.
// A literal, not a computed set, so a bundle that never reads a record drops it.
const REASONS = {
  release_key_invalid: 1,
  not_published: 1,
  download_failed: 1,
  malformed: 1,
  signature: 1,
  checksum: 1,
  version_mismatch: 1,
  update_required: 1,
  code_signature: 1,
  register_failed: 1,
  suppress_failed: 1,
  newer_installed: 1,
} satisfies Record<AcquireRefusal | "register_failed" | "suppress_failed" | "newer_installed", 1>

/** A release refusal, one of install-service's outcome reasons, or `other` for any reason outside that closed set. */
export type SetupFailureReason = keyof typeof REASONS | "other"

const closedReason = (value: unknown): SetupFailureReason =>
  typeof value === "string" && Object.hasOwn(REASONS, value) ? (value as SetupFailureReason) : "other"

/**
 * What the setup stopped on: the bootstrap's stop state, `internal_error` for a throw, or `unknown` for a code this omo
 * does not know (a record a newer omo wrote, or one edited by hand).
 */
export type SetupFailureCode =
  | "signed_out"
  | "keychain_locked"
  | "store_unavailable"
  | "service_degraded"
  | "not_published"
  | "account_unavailable"
  | "update_required"
  | "newer_installed"
  | "internal_error"
  | "unknown"

const ENABLE = "Run omo remote enable."

const FAILURES: Readonly<Record<SetupFailureCode, { readonly message: string; readonly next: string }>> = {
  signed_out: { message: "This device was not signed in when the setup ran.", next: `Sign in with omo login.` },
  keychain_locked: {
    message: "The keychain was locked when the setup ran.",
    next: `Unlock the keychain, then ${ENABLE}`,
  },
  store_unavailable: { message: "The credential store could not be read when the setup ran.", next: ENABLE },
  service_degraded: {
    message: "The OmO device service could not be installed or started on this device.",
    next: ENABLE,
  },
  not_published: { message: "The OmO device service release for this omo is not published yet.", next: ENABLE },
  account_unavailable: { message: "The account could not be checked when the setup ran.", next: ENABLE },
  update_required: {
    message: "This omo is too old for the OmO device service release.",
    next: `Update omo, then ${ENABLE}`,
  },
  newer_installed: {
    message:
      "A newer OmO device service than the one this omo pins is already installed on this device; it was left in place.",
    next: "Update omo, then run omo remote enable.",
  },
  internal_error: { message: "The setup stopped on an unexpected error.", next: ENABLE },
  unknown: { message: "The setup failed for a reason this omo does not recognize.", next: ENABLE },
}

const closedCode = (value: unknown): SetupFailureCode =>
  typeof value === "string" && Object.hasOwn(FAILURES, value) ? (value as SetupFailureCode) : "unknown"

/** What a status read reports about the background setup; nothing when none is on record or it succeeded. */
export type BackgroundSetup =
  | { readonly state: "in_progress"; readonly startedAt: string }
  | { readonly state: "interrupted"; readonly startedAt: string; readonly next: string }
  | {
      readonly state: "setup_failed"
      readonly code: SetupFailureCode
      /** The installer's reason (install-service's `reason`, a release refusal), when it gave one. */
      readonly reason?: SetupFailureReason
      readonly message: string
      readonly next: string
      readonly failedAt: string
    }

/** What the background child writes, in order: `started`, then `succeeded` or `failed`. */
export type BackgroundSetupOutcome =
  | { readonly state: "started"; readonly pid: number }
  | { readonly state: "succeeded" }
  | {
      readonly state: "failed"
      readonly code: SetupFailureCode
      /** The installer's reason as it gave it; the record keeps only a member of the closed set (`other` otherwise). */
      readonly reason?: string
    }

/** Whether a process is alive; EPERM means it is, under another user. */
export const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Writes the outcome atomically (a temp file renamed over the record), owner-only. Throws when it cannot. */
export function recordBackgroundSetup(stateDir: string, outcome: BackgroundSetupOutcome, nowMs = Date.now()): void {
  let record: Record<string, unknown>
  if (outcome.state === "failed") {
    const code = closedCode(outcome.code)
    record = {
      v: 1,
      state: "failed",
      code,
      ...(outcome.reason === undefined ? {} : { reason: closedReason(outcome.reason) }),
      message: FAILURES[code].message,
      at_ms: nowMs,
    }
  } else
    record =
      outcome.state === "started"
        ? { v: 1, state: "started", pid: outcome.pid, at_ms: nowMs }
        : { v: 1, state: "succeeded", at_ms: nowMs }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const path = join(stateDir, RECORD_FILE)
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

export function clearBackgroundSetup(stateDir: string): void {
  rmSync(join(stateDir, RECORD_FILE), { force: true })
}

// Date's own range, so a hand-edited timestamp never makes a status read throw.
const MAX_DATE_MS = 8.64e15

/**
 * The one reader every status surface uses (`omo remote status`, `omo account show`, the SDK's deviceService.status).
 * Only a device with no adopted identity has a setup to report: once the service holds one, it was set up. A `started`
 * record whose pid is gone is `interrupted`, never failed; an unreadable record reads as none.
 */
export function readBackgroundSetup(
  stateDir: string,
  isAlive: (pid: number) => boolean = processAlive,
): BackgroundSetup | undefined {
  if (existsSync(join(stateDir, DEVICE_IDENTITY_FILE))) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(stateDir, RECORD_FILE), "utf8"))
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  const atMs = record["at_ms"]
  if (record["v"] !== 1 || typeof atMs !== "number" || !Number.isInteger(atMs) || Math.abs(atMs) > MAX_DATE_MS)
    return undefined
  const at = new Date(atMs).toISOString()
  const pid = record["pid"]
  if (record["state"] === "started" && typeof pid === "number" && Number.isInteger(pid) && pid > 0)
    return isAlive(pid)
      ? { state: "in_progress", startedAt: at }
      : { state: "interrupted", startedAt: at, next: ENABLE }
  if (record["state"] !== "failed") return undefined
  const code = closedCode(record["code"])
  return {
    state: "setup_failed",
    code,
    ...(record["reason"] === undefined ? {} : { reason: closedReason(record["reason"]) }),
    ...FAILURES[code],
    failedAt: at,
  }
}
