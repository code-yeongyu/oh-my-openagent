export type OmoErrorCode =
  | "signed_out"
  | "session_ended"
  | "desktop_sign_in"
  | "credential_store_locked"
  | "credential_store_unavailable"
  | "service_unreachable"
  | "service_refused"
  | "device_service_unavailable"
  | "not_found"
  | "already_signed_in"
  | "held_by_device_service"
  | "approval_expired"
  | "approval_denied"
  | "device_limit"
  | "machine_exists"
  | "accounts_unreachable"
  | "path_not_allowed"
  | "session_not_found"
  | "invalid_value"
  | "not_editable_here"
  | "symlink_refused"
  | "invalid_config"
  | "policy_blocked"
  | "unchanged"
  | "changed_since_edit"
  | "backup_mismatch"
  | "backup_missing"
  | "receipt_not_found"
  | "receipt_mismatch"
  | "account_mismatch"
  | "conflict"
  | "count_changed"
  | "invalid_arguments"
  | "cancelled"
  | "timeout"
  | "internal_error"
  | "device_revoked_here"
  | "device_service_off"
  | "install_failed"
  | "not_online_before_deadline"
  | "signed_in_elsewhere"
  | "target_auth_failed"
  | "target_host_unverified"
  | "target_unreachable"
  | "unsupported_platform"
  | "invites_unavailable"
  | "invites_off"
  | "email_unverified"
  | "rate_limited"
  | "key_known"
  | "not_a_machine_device"
  | "access_not_open"
  | "clock_skew"
  | "invite_refused"
  | "target_omo_outdated"
  | "issuer_mismatch"
  | "target_device_service_install_failed"
  | "grant_unknown"
  | "grant_revoked"
  | "grant_expired"
  | "grant_exhausted"
  | "grant_name_prefix"
  | "grant_provider"

export type OmoError = {
  readonly code: OmoErrorCode
  readonly message: string
  readonly next_action: string
  readonly details?: Readonly<Record<string, unknown>>
}

/** Every SDK call answers data in the shape thread tool results use; nothing is thrown at the caller. */
export type OmoResult<T> =
  { readonly kind: "ok"; readonly value: T } | { readonly kind: "error"; readonly error: OmoError }

export const ok = <T>(value: T): OmoResult<T> => ({ kind: "ok", value })

export const refused = <T>(
  code: OmoErrorCode,
  message: string,
  next_action: string,
  details?: Readonly<Record<string, unknown>>,
): OmoResult<T> => ({
  kind: "error",
  error: { code, message, next_action, ...(details === undefined ? {} : { details }) },
})
