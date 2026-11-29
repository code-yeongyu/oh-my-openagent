import { type AddressRefusal, resolveDevice } from "@oh-my-opencode/thread-address-core"
import type { AccountAccess } from "../access"
import { revokeListed } from "../account"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import type { MemberOf } from "../root/members"

// `devices.revoke` (first-party design 4.2): signs ANOTHER device of the account out. The device is an id, a name or a
// unique id prefix, resolved by the one device resolver over a fresh list, every row read as online (a revoke reaches a
// device whatever its last-seen time); an ambiguity revokes nothing, this device is never revoked, confirm_name must equal
// the device's current name, and the revoke counts only once the account no longer lists the device.

type Refused = "not_found" | "ambiguous_target" | "invalid_arguments" | "internal_error"

const refuse = (code: Refused, reason: string, details: Readonly<Record<string, unknown>>) => ({
  kind: "error" as const,
  error: { code, message: `devices.revoke: ${reason}`, next_action: OMO_CODE_REGISTRY[code].next_action, details },
})

export function devicesRevoke(access: AccountAccess): MemberOf<"devices.revoke"> {
  return async ({ device, confirm_name: confirmName }) => {
    const answer = await revokeListed<AddressRefusal>(
      access,
      (listed, here) => {
        const rows = listed.map((row) => ({ id: row.id, name: row.name, online: true }))
        const resolved = resolveDevice({ here, devices: rows }, device, { online: false })
        return resolved.kind === "refusal" ? { refusal: resolved.refusal } : { id: resolved.device.id }
      },
      confirmName,
    )
    if (answer.kind === "error") return answer
    if ("refusal" in answer.value) {
      const { refusal } = answer.value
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
