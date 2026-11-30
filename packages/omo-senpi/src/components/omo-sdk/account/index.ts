import { syncRequestHeaders } from "@oh-my-opencode/memory-core/sync-capabilities"
import { isDeviceRevoked, type LiveDevice, listLiveDevices, revokeDevice } from "@oh-my-opencode/account-core"
import { z } from "zod"
import type { AccountAccess } from "../access"
import { failure, SIGN_IN } from "../access-failure"
import type { OmoFailure } from "../contract"
import { ok, refused } from "../result"
import { type AccountRuntime, accountRuntime } from "../root/account-runtime-file"
import { runSignIn } from "./sign-in"
import type { AccountApi, SignInProcess } from "./types"

export type { AccountApi, SignedIn, SignInOptions, SignInProcess, UserCode, WhoAmI } from "./types"

// The account service's device listing is read only here: the account's live devices, and (for enroll, so the root
// never carries it) whether the listing names an id as revoked.
export const liveDevices = (access: AccountAccess) => () => access.signedIn(({ session }) => listLiveDevices(session))

export const deviceRevoked = (access: AccountAccess, id: string) =>
  access.signedIn(({ session }) => isDeviceRevoked(session, id))

/**
 * devices.revoke's account side (for the enroll file, so the root never carries it): a fresh listing for `pick` to resolve
 * the caller's reference against, then the revoke of the device it picks, decided on that listing and read back.
 */
export const revokeListed = <Refusal>(
  access: AccountAccess,
  pick: (listed: readonly LiveDevice[], here: string) => { readonly id: string } | { readonly refusal: Refusal },
  confirmName: string,
) =>
  access.signedIn(async ({ device, session, refusalOf }) => {
    const listed = await listLiveDevices(session)
    const picked = pick(listed, device.id)
    if ("refusal" in picked) return picked
    const target = { id: picked.id, thisDeviceId: device.id, confirmName, listed }
    return { outcome: await revokeDevice(session, target, refusalOf) }
  })

export function createAccountApi(
  access: AccountAccess,
  signIn: { readonly process: SignInProcess | undefined; readonly env: Readonly<Record<string, string | undefined>> },
  /** The account runtime file (design amendment 36), which carries whoami's body; the real file unless a test passes one. */
  accountFile: () => Promise<Pick<AccountRuntime, "accountWhoami"> | OmoFailure> = accountRuntime(undefined, undefined),
): AccountApi {
  return {
    signIn: async (options) => {
      const blocked = access.blockedReason()
      if (blocked !== undefined) return blocked
      if (signIn.process === undefined)
        return refused(
          "internal_error",
          "this engine was not started by the omo launcher, so it cannot run a sign-in",
          "sign in from an omo session or the omo launcher",
        )
      return runSignIn(signIn.process, { origin: access.origin, env: signIn.env }, options)
    },
    devices: liveDevices(access),
    whoami: async () => {
      const blocked = access.blockedReason()
      if (blocked !== undefined) return blocked
      try {
        // The body is the account runtime file's, off the root's own file (P1b cold-import decision, amendment 36).
        const file = await accountFile()
        // The runtime-file loader answers only internal_error, with its own words and details.
        if ("kind" in file)
          return refused("internal_error", file.error.message, file.error.next_action, file.error.details)
        const read = await file.accountWhoami({ store: access.store(), session: access.session() })
        if (read.kind === "refused") return refused("signed_out", "this device is not signed in", SIGN_IN)
        const { device, account } = read.value
        if (account.kind === "unread") return failure(account.error)
        return ok({
          api: access.origin,
          device,
          ...(account.email === undefined ? {} : { email: account.email }),
          ...(account.accountId === undefined ? {} : { accountId: account.accountId }),
        })
      } catch (error) {
        return failure(error)
      }
    },
  }
}
