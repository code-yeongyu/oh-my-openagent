import { type AddressRefusal, resolveDevice } from "@oh-my-opencode/thread-address-core"
import type { AccountAccess } from "../access"
import { revokeListed } from "../account"
import type { MemberOf } from "../root/members"

// `devices.revoke` (first-party design 4.2): signs ANOTHER device of the account out. The device is an id, a name or a
// unique id prefix, resolved by the one device resolver over a fresh list, every row read as online (a revoke reaches a
// device whatever its last-seen time); an ambiguity revokes nothing, this device is never revoked, confirm_name must equal
// the device's current name, and the revoke counts only once the account no longer lists the device. The caller's signal
// and deadline_ms are honoured up to the DELETE: before the listing and again before the DELETE they answer cancelled or
// timeout with nothing revoked; a DELETE already sent is waited for, so the answer says what the account did.

type Refused = "not_found" | "ambiguous_target" | "invalid_arguments" | "internal_error" | "cancelled" | "timeout"
type Member = MemberOf<"devices.revoke">
type Answer = Awaited<ReturnType<Member>>
type MemberError = Extract<Answer, { readonly kind: "error" }>["error"]

/**
 * What this file answers the root: its own refusals carry no next_action, which the root fills in from its code registry
 * (so this file does not carry a second copy of it); an account refusal passes through with the one it has.
 */
export type RevokeAnswer =
  | Answer
  | {
      readonly kind: "error"
      readonly error: { readonly code: Refused; readonly message: string; readonly details: MemberError["details"] }
    }

const refuse = (code: Refused, reason: string, details: Readonly<Record<string, unknown>>): RevokeAnswer => ({
  kind: "error",
  error: { code, message: `devices.revoke: ${reason}`, details },
})

const stopped = (signal: AbortSignal): RevokeAnswer =>
  signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
    ? refuse("timeout", "the deadline passed before the device was revoked; nothing was revoked", {})
    : refuse("cancelled", "cancelled before the device was revoked; nothing was revoked", {})

export function devicesRevoke(
  access: AccountAccess,
): (input: Parameters<Member>[0], signal?: AbortSignal) => Promise<RevokeAnswer> {
  return async ({ device, confirm_name: confirmName }, signal) => {
    if (signal?.aborted === true) return stopped(signal)
    const answer = await revokeListed<AddressRefusal | { readonly stopped: AbortSignal }>(
      access,
      (listed, here) => {
        if (signal?.aborted === true) return { refusal: { stopped: signal } }
        const rows = listed.map((row) => ({ id: row.id, name: row.name, online: true }))
        const resolved = resolveDevice({ here, devices: rows }, device, { online: false })
        return resolved.kind === "refusal" ? { refusal: resolved.refusal } : { id: resolved.device.id }
      },
      confirmName,
    )
    if (answer.kind === "error") return answer
    if ("refusal" in answer.value) {
      const { refusal } = answer.value
      if ("stopped" in refusal) return stopped(refusal.stopped)
      return refuse(refusal.code === "ambiguous_target" ? refusal.code : "not_found", refusal.reason, refusal.details)
    }
    const { outcome } = answer.value
    switch (outcome.kind) {
      case "revoked":
        return { kind: "ok", value: { revoked: true, device: { id: outcome.device.id, name: outcome.device.name } } }
      case "not_found":
        return refuse("not_found", "no_device", {})
      default:
        return refuse(outcome.kind === "still_live" ? "internal_error" : "invalid_arguments", outcome.kind, {
          reason: outcome.kind,
          deviceId: outcome.device.id,
        })
    }
  }
}
