import { ApiRefusal, type LiveDevice, renameDevice } from "@oh-my-opencode/account-core"
import type { DeviceRow, RemoteClientDeps, RemoteFailure } from "../../remote"
import { createDeviceConnection } from "../../remote/device-connection"
import { createOmoNativeProductConfig } from "../../telemetry/product-identity"
import type { AccountAccess } from "../access"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import { noDeviceServiceHome } from "../device-service"
import { ok, type OmoResult, refused } from "../result"
import type { DeviceListing, DevicesApi, ListedDevice } from "./types"

export type { DeviceListing, DevicesApi, ListedDevice, LiveDevice } from "./types"

// devices.list is the remote module's devices.list (omo#13413): one listing path for every caller. The SDK runs in an eval
// cell that names no session of its own; the listing never reads the sender's id, only that it is a session.
const listedDevice = (row: DeviceRow): ListedDevice => ({
  id: row.id,
  name: row.name,
  ...(row.kind === undefined ? {} : { kind: row.kind }),
  platform: row.platform,
  ...(row.last_seen_ms === null ? {} : { lastSeenAt: new Date(row.last_seen_ms).toISOString() }),
  current: row.self === true,
})

const UNAVAILABLE: ReadonlySet<RemoteFailure["code"]> = new Set([
  "host_unavailable",
  "host_not_answering",
  "no_transport",
  "timeout",
  "cancelled",
])
const SIGNED_OUT: ReadonlySet<unknown> = new Set(["signed_out", "sign_in_required"])
const SERVICE_CHECK = "read deviceService.status for why, then retry"

// The module's failure in this SDK's codes. Its message is not passed on: every message here is the SDK's own text.
function listingFailure(failure: RemoteFailure): OmoResult<never> {
  const localCode = failure.details?.["local_api_code"]
  const details = { code: failure.code, ...(typeof localCode === "string" ? { local_api_code: localCode } : {}) }
  if (SIGNED_OUT.has(localCode))
    return refused("signed_out", "this device is not signed in", "sign this device in to OmO, then retry", details)
  if (UNAVAILABLE.has(failure.code))
    return refused(
      "device_service_unavailable",
      "this machine's device service could not list the account's devices",
      SERVICE_CHECK,
      details,
    )
  if (failure.code === "scope_denied" || failure.code === "relay_requires_paid_plan")
    return refused(
      "service_refused",
      "the device service refused to list the account's devices",
      SERVICE_CHECK,
      details,
    )
  return refused("internal_error", "the device listing failed unexpectedly", "retry; report it if it repeats", details)
}

// A signal that fired ends the call: its deadline (a timeout reason) or the caller's cancel. The rename may have reached
// the service before it fired, so the answer says the call stopped, not that nothing changed.
const aborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

function stopped<T>(signal: AbortSignal | undefined): OmoResult<T> {
  return signal?.reason instanceof DOMException && signal.reason.name === "TimeoutError"
    ? refused("timeout", "the rename did not finish before its deadline", OMO_CODE_REGISTRY.timeout.next_action)
    : refused("cancelled", "the rename was cancelled", OMO_CODE_REGISTRY.cancelled.next_action)
}

export function createDevicesApi(access: AccountAccess, listing: DeviceListing): DevicesApi {
  return {
    list: async () => {
      // The account precondition the listing always had: a closed SDK, a desktop launch, a device that is not signed in
      // or a credential store that cannot be read refuses before any device-service connection opens.
      const account = await access.signedIn(async () => undefined)
      if (account.kind === "error") return account
      const stateDir = listing.stateDir()
      if (stateDir === undefined) return noDeviceServiceHome()
      // The listing opens the remote client's connection alone, never the client: its session members carry the whole
      // cross-device send path, which only a thread call (threads.js) needs (#15576).
      const connection = createDeviceConnection({
        version: createOmoNativeProductConfig().packageVersion,
        stateDir,
        ...(listing.timers === undefined ? {} : { timers: listing.timers }),
      })
      try {
        const listed = await connection.devicesList({ signal: access.signal })
        if (listed.kind === "error") return listingFailure(listed)
        // With no device service the module answers this machine as a local-only row, which is no account device.
        if (listed.value.some((row) => row.kind === "local"))
          return refused("device_service_unavailable", "no device service runs on this machine", SERVICE_CHECK, {
            code: "not_installed",
          })
        return ok(listed.value.map(listedDevice))
      } finally {
        connection.close()
      }
    },
    rename: async ({ id, name }, { signal } = {}) => {
      if (aborted(signal)) return stopped(signal)
      const answer = await access.signedIn(async ({ session }) => {
        const renamed = await renameDevice(session, id, name.trim(), signal)
        // A device revoked between the rename and the read-back is gone from the account, as a 404 would have said.
        if (renamed === undefined) throw new ApiRefusal("not_found", 404, undefined, null, { resource: "device" })
        return renamed
      })
      return answer.kind === "error" && aborted(signal) ? stopped(signal) : answer
    },
  }
}
