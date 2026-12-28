import { REMOTE_CODES } from "../../remote/codes"
import { THREAD_ERROR_CODES } from "../../thread/errors"
import type { OmoErrorCode } from "../result"

// The three code lists design 4.4 unions into one registry: the thread taxonomy, the omo SDK's codes and the remote
// module's. OMO_SDK_CODES restates the omo SDK's union as a value; the assertion below fails the typecheck when the two
// drift apart.
const OMO_SDK_CODES = [
  "signed_out",
  "session_ended",
  "desktop_sign_in",
  "credential_store_locked",
  "credential_store_unavailable",
  "service_unreachable",
  "service_refused",
  "device_service_unavailable",
  "not_found",
  "already_signed_in",
  "held_by_device_service",
  "approval_expired",
  "approval_denied",
  "device_limit",
  "machine_exists",
  "accounts_unreachable",
  "path_not_allowed",
  "session_not_found",
  "invalid_value",
  "not_editable_here",
  "symlink_refused",
  "invalid_config",
  "policy_blocked",
  "unchanged",
  "changed_since_edit",
  "backup_mismatch",
  "backup_missing",
  "receipt_not_found",
  "receipt_mismatch",
  "account_mismatch",
  "conflict",
  "count_changed",
  "invalid_arguments",
  "cancelled",
  "timeout",
  "internal_error",
  "device_revoked_here",
  "device_service_off",
  "install_failed",
  "not_online_before_deadline",
  "signed_in_elsewhere",
  "target_auth_failed",
  "target_host_unverified",
  "target_unreachable",
  "unsupported_platform",
  "invites_unavailable",
  "invites_off",
  "email_unverified",
  "rate_limited",
  "key_known",
  "not_a_machine_device",
  "access_not_open",
  "clock_skew",
  "invite_refused",
  "target_omo_outdated",
  "issuer_mismatch",
  "target_device_service_install_failed",
  "grant_unknown",
  "grant_revoked",
  "grant_expired",
  "grant_exhausted",
  "grant_name_prefix",
  "grant_provider",
] as const satisfies readonly OmoErrorCode[]

type Missing = Exclude<OmoErrorCode, (typeof OMO_SDK_CODES)[number]>
const omoSdkCodesAreComplete: [Missing] extends [never] ? true : Missing = true
void omoSdkCodesAreComplete

export const SOURCE_CODES: readonly string[] = [
  ...new Set<string>([...THREAD_ERROR_CODES, ...OMO_SDK_CODES, ...REMOTE_CODES]),
]
