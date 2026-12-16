const ENROLL_STEPS = [
  "request",
  "reach",
  "preflight",
  "install",
  "account_state",
  "sign_in",
  "device_service",
  "read_back",
] as const
export type EnrollStep = (typeof ENROLL_STEPS)[number]

export type EnrollCode =
  | "invalid_arguments"
  | "target_unreachable"
  | "target_auth_failed"
  | "target_host_unverified"
  | "unsupported_platform"
  | "install_failed"
  | "target_omo_outdated"
  | "signed_in_elsewhere"
  | "device_revoked_here"
  | "credential_store_locked"
  | "credential_store_unavailable"
  | "approval_expired"
  | "approval_denied"
  | "device_limit"
  | "machine_exists"
  | "accounts_unreachable"
  | "device_service_off"
  | "not_online_before_deadline"
  | "device_service_unavailable"
  | "cancelled"
  | "signed_out"
  | "invites_unavailable"
  | "invites_off"
  | "email_unverified"
  | "rate_limited"
  | "key_known"
  | "not_a_machine_device"
  | "access_not_open"
  | "clock_skew"
  | "invite_refused"
  | "issuer_mismatch"
  | "target_device_service_install_failed"
  | "relay_requires_paid_plan"
  | "grant_unknown"
  | "grant_revoked"
  | "grant_expired"
  | "grant_exhausted"
  | "grant_name_prefix"
  | "grant_provider"
  | "internal_error"

export type StepReceipt = {
  readonly step: EnrollStep
  readonly outcome: "ok" | "skipped" | "refused"
  /** A short machine-readable note built on the caller (never remote output). */
  readonly note?: string
}

/** The enrollment grant a device was enrolled under and the agent session that spent it: what a revoke under it names. */
export type GrantSpent = { readonly id: string; readonly session: string }

export type EnrolledDevice = {
  readonly id: string
  readonly name: string
  readonly platform?: string
  readonly grant?: GrantSpent
}

export type EnrollOutcome =
  | {
      readonly kind: "enrolled"
      readonly api: string
      readonly device: EnrolledDevice
      readonly already: boolean
      readonly steps: readonly StepReceipt[]
    }
  | {
      readonly kind: "refused"
      readonly api: string
      readonly step: EnrollStep
      readonly code: EnrollCode
      readonly message: string
      readonly next_action: string
      readonly details?: Readonly<Record<string, unknown>>
      readonly steps: readonly StepReceipt[]
    }

export class StepRefusal extends Error {
  constructor(
    readonly code: EnrollCode,
    readonly reason: string,
    readonly nextAction: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(reason)
  }
}
