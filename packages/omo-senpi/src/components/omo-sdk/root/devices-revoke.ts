import type { CustodyLog, CustodyOutcome } from "@oh-my-opencode/account-core/calls/custody-log"
import type { AccountAccess } from "../access"
import type { CallOptions, OmoFailure } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import type { RevokeAnswer } from "../devices/revoke"
import { launchBlocked } from "./account"
import type { EnrollRuntime } from "./enroll-runtime-file"
import type { MemberOf } from "./members"

// devices.revoke on the root bears custody (security design 8.2, #15565), as account.forget does: a desktop launch is one
// refused record before anything loads; otherwise a started record before the credential store is read and a terminal
// record with the outcome and its code, never the device reference or confirm_name the caller passed. A log that cannot
// be written never blocks the revoke; an ok answer then carries audit_unavailable.

// The refusals the call itself decides (the caller's reference, its confirmation, this device's sign-in); any other
// error is the account service or the credential store failing.
const REFUSED = new Set<string>(["not_found", "ambiguous_target", "invalid_arguments", "signed_out", "session_ended"])

function terminal(answer: RevokeAnswer): { readonly outcome: CustodyOutcome; readonly code?: string } {
  if (answer.kind === "ok") return { outcome: "ok" }
  const { code, details } = answer.error
  if (code === "cancelled" || code === "timeout") return { outcome: "cancelled", code }
  // The DELETE was sent and the account still lists the device: the revoke is left unconfirmed.
  if (details?.["reason"] === "still_live") return { outcome: "partial", code: "still_live" }
  return { outcome: REFUSED.has(code) ? "refused" : "failed", code }
}

export function devicesRevokeMember(options: {
  readonly access: AccountAccess
  readonly custody: CustodyLog
  readonly load: () => Promise<EnrollRuntime | OmoFailure>
  readonly signal: (callOptions: CallOptions) => AbortSignal | undefined
}): MemberOf<"devices.revoke"> {
  const { access, custody } = options
  return async (input, callOptions = {}) => {
    const blocked = await launchBlocked(access, custody, "devices.revoke")
    if (blocked !== undefined) return blocked
    const loaded = await options.load()
    if ("kind" in loaded) return loaded
    const operation = await custody.begin("devices.revoke")
    let answer: RevokeAnswer
    try {
      answer = await loaded.devicesRevoke(access)(input, options.signal(callOptions))
    } catch (error) {
      await operation.end("failed", "internal_error")
      throw error
    }
    const read = terminal(answer)
    const ended = await operation.end(read.outcome, read.code)
    if (answer.kind === "ok")
      return operation.recorded && ended ? answer : { kind: "ok", value: { ...answer.value, audit_unavailable: true } }
    const { error } = answer
    if ("next_action" in error) return { kind: "error", error }
    return { kind: "error", error: { ...error, next_action: OMO_CODE_REGISTRY[error.code].next_action } }
  }
}
