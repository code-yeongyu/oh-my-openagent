import { signInHint } from "./accounts-gate"

// The account service's refusal codes this client knows, and what each asks of the person: the message keys on the code
// and status, never on the server's text.

const REFUSAL_CODES = [
  "unauthorized",
  "account_deleted",
  "reauth_required",
  "invalid_grant",
  "device_revoked",
  "entitlement_required",
  "authorization_pending",
  "slow_down",
  "access_denied",
  "expired_token",
  "rate_limited",
  "internal",
  "unavailable",
  "forbidden",
  "invalid_request",
  "not_found",
  "client_upgrade_required",
  "writer_floor_mismatch",
  "service_upgrade_required",
  "refresh_recovery_expired",
  "machine_exists",
  // The device invite routes' own (#14368): a switched-off account, a known key, a reused assertion, a clock off.
  "not_available",
  "conflict",
  "jti_replayed",
  "clock_skew",
  "access_not_open",
] as const
export type RefusalCode = (typeof REFUSAL_CODES)[number] | "unknown"
export const isKnownRefusal = (code: string): code is (typeof REFUSAL_CODES)[number] =>
  (REFUSAL_CODES as readonly string[]).includes(code)

/** What a refused request asks of the person; the message keys on this, never on the server's text. */
export type RefusalGuidance =
  "sign_in_again" | "wait" | "service_trouble" | "update_omo" | "account_deleted" | "account_refused" | "machine_exists"

export function refusalGuidance(code: RefusalCode, status: number): RefusalGuidance {
  switch (code) {
    case "unauthorized":
    case "reauth_required":
    case "invalid_grant":
    case "device_revoked":
    case "expired_token":
      return "sign_in_again"
    case "rate_limited":
    case "slow_down":
      return "wait"
    case "internal":
    case "unavailable":
      return "service_trouble"
    case "invalid_request":
    case "not_found":
      return "update_omo"
    case "account_deleted":
      return "account_deleted"
    case "machine_exists":
      return "machine_exists"
    case "entitlement_required":
    case "forbidden":
    case "access_denied":
    case "authorization_pending":
    case "not_available":
    case "conflict":
    case "jti_replayed":
    case "clock_skew":
    case "access_not_open":
      return "account_refused"
    case "client_upgrade_required":
    case "writer_floor_mismatch":
    case "service_upgrade_required":
    case "refresh_recovery_expired":
    case "unknown":
      if (status === 401) return "sign_in_again"
      if (status === 429) return "wait"
      if (status >= 500) return "service_trouble"
      return "account_refused"
  }
}

export function refusalMessage(guidance: RefusalGuidance): string {
  switch (guidance) {
    case "sign_in_again":
      return `Your OmO sign-in ended. ${signInHint("again")}`
    case "wait":
      return "OmO accounts got too many requests from this computer. Wait a minute, then try again."
    case "service_trouble":
      return "OmO accounts are having trouble right now. Try again in a few minutes."
    case "update_omo":
      return "This version of omo can't complete that request. Update omo with omo update, then try again."
    case "account_deleted":
      return "This OmO account was deleted. Sign in with another account to keep using OmO."
    case "account_refused":
      return "OmO accounts refused this request for your account. Check your account and its devices, then try again."
    case "machine_exists":
      return "This computer already has an OmO device. Use its existing sign-in, or remove or replace that device on the Devices page of your OmO account, then try again."
  }
}
