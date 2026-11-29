import { pendingInviteKeysFile, redeemDeviceInvite } from "../omo-opencode/src/cli/service-auth/device-invite-redeem"
import { generateDeviceKeys } from "../omo-opencode/src/cli/service-auth/device-keys"
import { deviceName, devicePlatform } from "../omo-opencode/src/cli/service-auth/device-name"
import { beginLogin } from "../omo-opencode/src/cli/service-auth/login-prelude"
import { advertisesMachineIdentity, readMachineDigest } from "../omo-opencode/src/cli/service-auth/machine-digest"
import { ApiRefusal, RequestFailure } from "../omo-opencode/src/cli/service-auth/protocol"
import { finishSignIn, type SignInVerbDependencies } from "./account-sign-in-finish"
import { internalRefusal, preconditionRefusal, type Refusal, refusal, type SignInEvent } from "./account-sign-in-events"
import { ACCOUNT_EXIT } from "./account-show"

// The invite route of `omo account sign-in` (#14368), in two steps the enrolling device drives. `keys` makes this
// machine's device keys, keeps the private halves in an owner-only file and reports the public signing key; the caller
// mints an invite for exactly that key. `redeem` proves possession of the key to redeem it and stores the credential. The
// invite is a secret: it is read from stdin only, sent only in the redeem request, and never printed, logged or put in a
// refusal.

const pendingKeys = (dependencies: SignInVerbDependencies) =>
  dependencies.pendingInviteKeys ?? pendingInviteKeysFile(dependencies.api, dependencies.home)

function refuse(dependencies: SignInVerbDependencies, refused: Refusal, error?: unknown): number {
  // Only the error's class name: its message is never this module's own text.
  if (refused.code === "internal_error" && error !== undefined)
    dependencies.error(`the invite sign-in failed (${error instanceof Error ? error.name : typeof error})`)
  dependencies.output(JSON.stringify(refused satisfies SignInEvent))
  return refused.code === "already_signed_in" || refused.code === "machine_exists"
    ? ACCOUNT_EXIT.conflict
    : ACCOUNT_EXIT.failed
}

export async function inviteKeys(dependencies: SignInVerbDependencies, name: string | undefined): Promise<number> {
  try {
    await beginLogin(dependencies.session, dependencies.deviceService, dependencies.api)
  } catch (error) {
    return refuse(dependencies, preconditionRefusal(error) ?? internalRefusal(error), error)
  }
  // Fresh keys on every call: the service refuses a key an unspent invite already names, so a retry needs new ones.
  const keys = generateDeviceKeys()
  await pendingKeys(dependencies).write(keys)
  const event: SignInEvent = {
    event: "invite_keys",
    signingKey: keys.public.signingKey,
    platform: devicePlatform(),
    name: name ?? deviceName(),
  }
  dependencies.output(JSON.stringify(event))
  return ACCOUNT_EXIT.ok
}

/** The redeem route's answers (the service's redeem-route.ts): two typed admissions, the clock, else the uniform one. */
function redeemRefusal(error: unknown): Refusal {
  const unavailable = refusal(
    "invites_unavailable",
    "this OmO service takes no device invites",
    "enroll with a code instead",
  )
  if (error instanceof RequestFailure && error.responseStatus === 404) return unavailable
  if (!(error instanceof ApiRefusal)) return preconditionRefusal(error) ?? internalRefusal(error)
  const { reason, used, limit } = error.reason
  if (error.code === "entitlement_required" && reason === "device_limit")
    return refusal(
      "device_limit",
      "the account has reached its device limit",
      "remove a device the account no longer uses, then enroll again",
      { ...(used === undefined ? {} : { used }), ...(limit === undefined ? {} : { limit }) },
    )
  if (error.code === "machine_exists")
    return refusal(
      "machine_exists",
      "this machine already has a device on the account",
      "remove that device from the account, then enroll again",
      error.machineDevice.deviceId === undefined ? undefined : { deviceId: error.machineDevice.deviceId },
    )
  if (error.code === "clock_skew")
    return refusal("clock_skew", "this machine's clock is off", "set the machine's clock, then enroll again")
  if (error.code === "forbidden")
    return refusal("invite_refused", "the device invite was refused", "enroll again for a new invite")
  if (error.status === 404) return unavailable
  return preconditionRefusal(error) ?? internalRefusal(error)
}

export async function redeemInvite(
  dependencies: SignInVerbDependencies,
  redeem: { readonly invite: string; readonly issuer: string },
): Promise<number> {
  const { session, api } = dependencies
  const pending = pendingKeys(dependencies)
  try {
    const health = await beginLogin(session, dependencies.deviceService, api)
    const keys = await pending.read()
    if (keys === null)
      return refuse(
        dependencies,
        refusal("invite_keys_missing", "this machine holds no keys for an invite", "enroll again from the start"),
      )
    const digest = advertisesMachineIdentity(health)
      ? await (dependencies.machineDigest ?? readMachineDigest)()
      : undefined
    const grant = await redeemDeviceInvite(session, {
      invite: redeem.invite,
      issuer: redeem.issuer,
      keys,
      ...(digest === undefined ? {} : { machineDigest: digest }),
      now: (dependencies.now ?? Date.now)(),
    })
    await session.save({ ...grant, ...keys.private })
    await pending.remove()
  } catch (error) {
    return refuse(dependencies, redeemRefusal(error), error)
  }
  return finishSignIn(dependencies)
}
