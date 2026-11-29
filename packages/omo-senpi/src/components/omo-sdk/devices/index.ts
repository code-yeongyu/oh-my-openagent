import { ApiRefusal, type LiveDevice, listLiveDevices, renameDevice } from "@oh-my-opencode/account-core"
import type { AccountAccess } from "../access"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import { type OmoResult, refused } from "../result"

export type { LiveDevice }

export type DevicesApi = {
  readonly list: () => Promise<OmoResult<readonly LiveDevice[]>>
  /** Renames a device of this account and answers it as the account lists it afterwards. */
  readonly rename: (
    target: { readonly id: string; readonly name: string },
    options?: { readonly signal?: AbortSignal },
  ) => Promise<OmoResult<LiveDevice>>
}

// A signal that fired ends the call: its deadline (a timeout reason) or the caller's cancel. The rename may have reached
// the service before it fired, so the answer says the call stopped, not that nothing changed.
const aborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

function stopped<T>(signal: AbortSignal | undefined): OmoResult<T> {
  return signal?.reason instanceof DOMException && signal.reason.name === "TimeoutError"
    ? refused("timeout", "the rename did not finish before its deadline", OMO_CODE_REGISTRY.timeout.next_action)
    : refused("cancelled", "the rename was cancelled", OMO_CODE_REGISTRY.cancelled.next_action)
}

export function createDevicesApi(access: AccountAccess): DevicesApi {
  return {
    list: () => access.signedIn(({ session }) => listLiveDevices(session)),
    rename: async ({ id, name }, { signal } = {}) => {
      if (aborted(signal)) return stopped(signal)
      const answer = await access.signedIn(async ({ session }) => {
        await renameDevice(session, id, name.trim(), signal)
        const renamed = (await listLiveDevices(session, signal)).find((device) => device.id === id)
        // A device revoked between the rename and the read-back is gone from the account, as a 404 would have said.
        if (renamed === undefined) throw new ApiRefusal("not_found", 404, undefined, null, { resource: "device" })
        return renamed
      })
      return answer.kind === "error" && aborted(signal) ? stopped(signal) : answer
    },
  }
}
