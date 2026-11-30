import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// How the device-service setup that `omo login` hands to a detached `omo remote enable` ended (omo#15672). The child
// writes `started` with its pid, then its result; nothing else in this process tree sees its output or exit status. The
// record holds a code and this module's fixed text, never a command's output or a credential.

/** The adopted identity the device service keeps in its state dir; a sign-out erases it, nothing else does. */
export const DEVICE_IDENTITY_FILE = "device-identity.json"

const RECORD_FILE = "background-setup.json"

const TOKEN = /^[a-z][a-z0-9_]{0,63}$/

/** What the setup stopped on: the bootstrap's stop state, or `internal_error` for a throw. */
export type SetupFailureCode =
  | "signed_out"
  | "keychain_locked"
  | "store_unavailable"
  | "service_degraded"
  | "not_published"
  | "account_unavailable"
  | "update_required"
  | "internal_error"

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
  internal_error: { message: "The setup stopped on an unexpected error.", next: ENABLE },
}

/** What a status read reports about the background setup; nothing when none is on record or it succeeded. */
export type BackgroundSetup =
  | { readonly state: "in_progress"; readonly startedAt: string }
  | { readonly state: "interrupted"; readonly startedAt: string; readonly next: string }
  | {
      readonly state: "setup_failed"
      readonly code: SetupFailureCode
      /** The installer's own reason token (install-service's `reason`, a release refusal), when it gave one. */
      readonly reason?: string
      readonly message: string
      readonly next: string
      readonly failedAt: string
    }

/** What the background child writes, in order: `started`, then `succeeded` or `failed`. */
export type BackgroundSetupOutcome =
  | { readonly state: "started"; readonly pid: number }
  | { readonly state: "succeeded" }
  | { readonly state: "failed"; readonly code: SetupFailureCode; readonly reason?: string }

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
  const record =
    outcome.state === "failed"
      ? {
          v: 1,
          state: "failed",
          code: outcome.code,
          ...(outcome.reason !== undefined && TOKEN.test(outcome.reason) ? { reason: outcome.reason } : {}),
          message: FAILURES[outcome.code].message,
          at_ms: nowMs,
        }
      : { v: 1, ...outcome, at_ms: nowMs }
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

const isFailureCode = (value: unknown): value is SetupFailureCode => typeof value === "string" && value in FAILURES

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
  if (record["v"] !== 1 || typeof atMs !== "number") return undefined
  const at = new Date(atMs).toISOString()
  const pid = record["pid"]
  if (record["state"] === "started" && typeof pid === "number" && Number.isInteger(pid) && pid > 0)
    return isAlive(pid)
      ? { state: "in_progress", startedAt: at }
      : { state: "interrupted", startedAt: at, next: ENABLE }
  const code = record["code"]
  if (record["state"] !== "failed" || !isFailureCode(code)) return undefined
  const reason = record["reason"]
  return {
    state: "setup_failed",
    code,
    ...(typeof reason === "string" && TOKEN.test(reason) ? { reason } : {}),
    ...FAILURES[code],
    failedAt: at,
  }
}
