import { OMO_CODE_REGISTRY } from "../contract/codes"
import type { ExitRule, SurfaceExits } from "."

// The account verbs' exits as they print today (omo-native account-devices.ts and account-session-outcome.ts over
// account-show.ts ACCOUNT_EXIT). Every registered code a surface does not rule exits 1, so a code the registry gains
// later is decided as the verb prints it instead of falling outside the surface.

/** `omo account sign-in`: 2 invalid input, 3 this machine already has a sign-in or a device. */
const ACCOUNT_SIGN_IN: readonly ExitRule[] = [
  { code: "invalid_arguments", exit: 2 },
  { code: "already_signed_in", exit: 3 },
  { code: "machine_exists", exit: 3 },
]

/** `omo account devices revoke`: 1 no such device or a name mismatch, 2 invalid input, 4 signed out, 5 ended, 7 locked, 9 store unavailable. */
const ACCOUNT_DEVICES_REVOKE: readonly ExitRule[] = [
  { code: "confirmation_mismatch", exit: 1 },
  { code: "invalid_arguments", exit: 2 },
  { code: "signed_out", exit: 4 },
  { code: "session_ended", exit: 5 },
  { code: "credential_store_locked", exit: 7 },
  { code: "credential_store_unavailable", exit: 9 },
]

/** `omo account retire-sync` (account-cli.ts): 0 retired, 2 without an --account, 1 any failure. */
const ACCOUNT_RETIRE_SYNC: readonly ExitRule[] = [{ code: "invalid_arguments", exit: 2 }]

/** Each account surface's rules under the CLI entry strings of the rows whose verbs print through it. */
const ACCOUNT_RULES: Readonly<Record<string, readonly ExitRule[]>> = {
  "account sign-in": ACCOUNT_SIGN_IN,
  "account devices revoke": ACCOUNT_DEVICES_REVOKE,
  "account retire-sync": ACCOUNT_RETIRE_SYNC,
}

/** The account surfaces over a code list: each exits 1 for every listed code its rules do not decide. */
const accountSurfaceExits = (
  codes: readonly string[] = Object.keys(OMO_CODE_REGISTRY),
): Readonly<Record<string, SurfaceExits>> =>
  Object.fromEntries(
    Object.entries(ACCOUNT_RULES).map(([surface, rules]) => [
      surface,
      { ok: 0, refused: { exit: 1, codes: codes.filter((code) => !rules.some((rule) => rule.code === code)) }, rules },
    ]),
  )

export const ACCOUNT_SURFACE_EXITS = accountSurfaceExits()
