// The events `omo account sign-in` prints, one JSON object per line. Its refusals are worded in account-sign-in.ts, the
// one module of the verb that reads the account service's errors: a service or store message can carry a credential, so
// none is passed on.

export type DeviceServiceOutcome = "on" | "kept_off" | "not_on" | "background"

export type SignInRefusalCode =
  | "already_signed_in"
  | "held_by_device_service"
  | "approval_expired"
  | "approval_denied"
  | "device_limit"
  | "machine_exists"
  | "accounts_unreachable"
  | "credential_store_locked"
  | "credential_store_unavailable"
  | "invite_refused"
  | "invite_keys_missing"
  | "invites_unavailable"
  | "issuer_mismatch"
  | "clock_skew"
  | "internal_error"

/** How a sign-in can start: `code` waits for a person's approval, `invite` redeems a device invite (#14368). */
export const SIGN_IN_ROUTES = ["code", "invite"] as const

export type SignInEvent =
  | { readonly event: "ready"; readonly via: readonly (typeof SIGN_IN_ROUTES)[number][] }
  | {
      readonly event: "code"
      readonly verificationUri: string
      readonly userCode: string
      readonly matchingCode: string
      readonly expiresAt: string
    }
  | { readonly event: "invite_keys"; readonly signingKey: string; readonly platform: string; readonly name: string }
  | {
      readonly event: "signed_in"
      readonly api: string
      readonly device: { readonly id: string; readonly name: string }
      readonly replacedDeviceId?: string
      readonly deviceService: DeviceServiceOutcome
    }
  | {
      readonly event: "refused"
      readonly code: SignInRefusalCode
      readonly message: string
      readonly next_action: string
      readonly details?: Readonly<Record<string, unknown>>
    }

export type Refusal = Extract<SignInEvent, { event: "refused" }>

export const refusal = (
  code: SignInRefusalCode,
  message: string,
  next_action: string,
  details?: Readonly<Record<string, unknown>>,
): Refusal => ({ event: "refused", code, message, next_action, ...(details === undefined ? {} : { details }) })
