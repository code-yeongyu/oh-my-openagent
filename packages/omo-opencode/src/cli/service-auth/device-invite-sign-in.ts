import { type PendingInviteKeys, redeemDeviceInvite } from "./device-invite-redeem"
import { generateDeviceKeys } from "./device-keys"
import { deviceName, devicePlatform } from "./device-name"
import { beginLogin } from "./login-prelude"
import { advertisesMachineIdentity, readMachineDigest } from "./machine-digest"
import { ApiRefusal, RequestFailure } from "./protocol"
import type { DeviceServiceHandoff, Session } from "./session"

// The new machine's two invite steps (#14368), as `loginDevice` is the device-code route's: the account work only, with
// the redeem route's answers as typed reasons. A precondition, store or connection failure is thrown as the device-code
// route throws it, so a caller words both routes' shared failures once. The invite never appears in a reason.

export type InviteSteps = {
  readonly session: Session
  readonly deviceService: DeviceServiceHandoff | undefined
  readonly api: string
  readonly pending: PendingInviteKeys
}

/** Makes this machine's device keys, keeps the private halves pending, and answers what the inviter mints for. */
export async function inviteKeysStep(steps: InviteSteps, name: string | undefined) {
  await beginLogin(steps.session, steps.deviceService, steps.api)
  // Fresh keys on every call: the service refuses a key an unspent invite already names, so a retry needs new ones.
  const keys = generateDeviceKeys()
  await steps.pending.write(keys)
  return { signingKey: keys.public.signingKey, platform: devicePlatform(), name: name ?? deviceName() }
}

export type InviteRedeemRefusal =
  | { readonly reason: "keys_missing" | "invites_unavailable" | "clock_skew" | "invite_refused" }
  | { readonly reason: "device_limit"; readonly used?: number; readonly limit?: number }
  | { readonly reason: "machine_exists"; readonly deviceId?: string }

/** The redeem route's answers (the service's redeem-route.ts): two typed admissions, the clock, else the uniform one. */
function redeemRefusal(error: unknown): InviteRedeemRefusal | undefined {
  if (error instanceof RequestFailure && error.responseStatus === 404) return { reason: "invites_unavailable" }
  if (!(error instanceof ApiRefusal)) return undefined
  const { reason, used, limit } = error.reason
  if (error.code === "entitlement_required" && reason === "device_limit")
    return {
      reason: "device_limit",
      ...(used === undefined ? {} : { used }),
      ...(limit === undefined ? {} : { limit }),
    }
  if (error.code === "machine_exists") {
    const { deviceId } = error.machineDevice
    return deviceId === undefined ? { reason: "machine_exists" } : { reason: "machine_exists", deviceId }
  }
  if (error.code === "clock_skew") return { reason: "clock_skew" }
  if (error.code === "forbidden") return { reason: "invite_refused" }
  return error.status === 404 ? { reason: "invites_unavailable" } : undefined
}

/** Redeems the invite with a proof under the pending key and stores the credential; undefined once it is stored. */
export async function redeemInviteStep(
  steps: InviteSteps,
  redeem: {
    readonly invite: string
    readonly issuer: string
    readonly machineDigest: (() => Promise<string | undefined>) | undefined
    readonly now: number
  },
): Promise<InviteRedeemRefusal | undefined> {
  const health = await beginLogin(steps.session, steps.deviceService, steps.api)
  const keys = await steps.pending.read()
  if (keys === null) return { reason: "keys_missing" }
  const digest = advertisesMachineIdentity(health) ? await (redeem.machineDigest ?? readMachineDigest)() : undefined
  try {
    const grant = await redeemDeviceInvite(steps.session, {
      invite: redeem.invite,
      issuer: redeem.issuer,
      keys,
      ...(digest === undefined ? {} : { machineDigest: digest }),
      now: redeem.now,
    })
    await steps.session.save({ ...grant, ...keys.private })
  } catch (error) {
    const refused = redeemRefusal(error)
    if (refused === undefined) throw error
    return refused
  }
  await steps.pending.remove()
  return undefined
}
