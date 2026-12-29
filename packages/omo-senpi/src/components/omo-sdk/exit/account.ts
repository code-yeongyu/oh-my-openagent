import { OMO_CODE_REGISTRY } from "../contract/codes"
import type { ExitRule, SurfaceExits } from "."

// The account verbs' exits as they print today (omo-native account-show.ts ACCOUNT_EXIT for `omo account`, with
// account-devices.ts and account-session-outcome.ts over it; 0 or 1 for login, logout and whoami, which set exit 1 on any
// failure). Every registered code a surface does not rule exits 1, so a
// code the registry gains later is decided as the verb prints it instead of falling outside the surface.

/** `omo account show`: 2 invalid input, 7 keychain locked, 9 store unavailable, 11 delete refused. */
const ACCOUNT_SHOW: readonly ExitRule[] = [
  { code: "invalid_arguments", exit: 2 },
  { code: "credential_store_locked", exit: 7 },
  { code: "credential_store_unavailable", details: { reason: "unreadable_credential" }, exit: 1 },
  { code: "credential_store_unavailable", details: { reason: "keychain_unavailable" }, exit: 8 },
  { code: "credential_store_unavailable", details: { reason: "delete_refused" }, exit: 11 },
  { code: "credential_store_unavailable", exit: 9 },
]

/** `omo account sign-in`: 2 invalid input, 3 this machine already has a sign-in or a device. */
const ACCOUNT_SIGN_IN: readonly ExitRule[] = [
  { code: "invalid_arguments", exit: 2 },
  { code: "already_signed_in", exit: 3 },
  { code: "held_by_device_service", exit: 3 },
  { code: "machine_exists", exit: 3 },
]

/** `omo account forget`: 3 another device named, 2 invalid input, 1 unreadable credential, 7 locked, 9 store unavailable, 11 delete refused. */
const ACCOUNT_FORGET: readonly ExitRule[] = [
  { code: "invalid_arguments", details: { reason: "other_device" }, exit: 3 },
  { code: "invalid_arguments", exit: 2 },
  { code: "credential_store_locked", exit: 7 },
  { code: "credential_store_unavailable", details: { reason: "unreadable_credential" }, exit: 1 },
  { code: "credential_store_unavailable", details: { reason: "keychain_unavailable" }, exit: 8 },
  { code: "credential_store_unavailable", details: { reason: "delete_refused" }, exit: 11 },
  { code: "credential_store_unavailable", exit: 9 },
]

/** `omo account store`: 2 not macOS, 9 helper missing, 1 the switch refused, 7 locked, 11 delete refused. */
const ACCOUNT_STORE: readonly ExitRule[] = [
  { code: "unsupported", details: { reason: "macos_only" }, exit: 2 },
  { code: "credential_store_unavailable", details: { reason: "helper_unavailable" }, exit: 9 },
  { code: "credential_store_unavailable", details: { reason: "switch_failed" }, exit: 1 },
  { code: "invalid_arguments", exit: 2 },
  { code: "credential_store_locked", exit: 7 },
  { code: "credential_store_unavailable", details: { reason: "keychain_unavailable" }, exit: 8 },
  { code: "credential_store_unavailable", details: { reason: "delete_refused" }, exit: 11 },
  { code: "credential_store_unavailable", exit: 9 },
  { code: "unsupported", exit: 1 },
]

/**
 * `omo account devices revoke`: 1 no such device or a name mismatch, 2 invalid input, 4 signed out, 5 ended, 7 locked,
 * 9 store unavailable, 12 the account has not accepted the current Terms.
 */
const ACCOUNT_DEVICES_REVOKE: readonly ExitRule[] = [
  { code: "service_refused", details: { code: "terms_not_accepted" }, exit: 12 },
  { code: "confirmation_mismatch", exit: 1 },
  { code: "invalid_arguments", exit: 2 },
  { code: "signed_out", exit: 4 },
  { code: "session_ended", exit: 5 },
  { code: "credential_store_locked", exit: 7 },
  { code: "credential_store_unavailable", exit: 9 },
]

/** `omo login`, `omo whoami`: 1 on any failure. */
const SERVICE_AUTH: readonly ExitRule[] = []

/** `omo logout`: 9 when the credential store could not be read (#11065, locked or unavailable), else 1. */
const LOGOUT: readonly ExitRule[] = [
  { code: "credential_store_locked", exit: 9 },
  { code: "credential_store_unavailable", exit: 9 },
]

/** `omo account retire-sync` (account-cli.ts): 0 retired, 2 without an --account, 1 any failure. */
const ACCOUNT_RETIRE_SYNC: readonly ExitRule[] = [{ code: "invalid_arguments", exit: 2 }]

/** Each account surface's rules under the CLI entry strings of the rows whose verbs print through it. */
const ACCOUNT_RULES: Readonly<Record<string, readonly ExitRule[]>> = {
  "account show": ACCOUNT_SHOW,
  "account sign-in": ACCOUNT_SIGN_IN,
  "account forget": ACCOUNT_FORGET,
  "account devices revoke": ACCOUNT_DEVICES_REVOKE,
  "account store status": ACCOUNT_STORE,
  "account store enable": ACCOUNT_STORE,
  "account store disable": ACCOUNT_STORE,
  login: SERVICE_AUTH,
  logout: LOGOUT,
  whoami: SERVICE_AUTH,
  "account retire-sync": ACCOUNT_RETIRE_SYNC,
}

/** The account surfaces over a code list: each exits 1 for every listed code its rules do not decide. */
export const accountSurfaceExits = (
  codes: readonly string[] = Object.keys(OMO_CODE_REGISTRY),
): Readonly<Record<string, SurfaceExits>> =>
  Object.fromEntries(
    Object.entries(ACCOUNT_RULES).map(([surface, rules]) => [
      surface,
      { ok: 0, refused: { exit: 1, codes: codes.filter((code) => !rules.some((rule) => rule.code === code)) }, rules },
    ]),
  )

export const ACCOUNT_SURFACE_EXITS = accountSurfaceExits()
