import { desktopListKeysGuarded } from "./desktop-sync/desktopSyncKeys"
import type { SyncKeysRequest, SyncKeysResponse } from "./sync-rpc-contract"
import type { SyncRpcAccount, SyncRpcOperation, SyncRpcOptions } from "./sync-rpc-ports"

/** Listed only for the desktop account whose main process advertises the device list; the CLI source never does. */
export const deviceListFeature = async (options: SyncRpcOptions): Promise<boolean> => {
  const account = await options.source()
  return account !== null && desktopListKeysGuarded(account.descriptor)
}

/**
 * Whether the account's keys live on the signed device list, so no chain ceremony may start. Main answers this, not a
 * read of the service: a fresh account reads as `chain` there for every caller that cannot found a device list.
 */
export const onDeviceList = async (ports: Pick<SyncRpcOperation, "keys">): Promise<boolean> => {
  if (ports.keys === undefined) return false
  const seen = await ports.keys.refresh()
  return seen.ok || (seen.reason !== "chain_path" && seen.reason !== "not_launched")
}

/** `omo.memory.sync.keys`: hands one operation to desktop main and answers its outcome. */
export async function runSyncKeys(
  ports: SyncRpcOperation,
  account: SyncRpcAccount,
  request: SyncKeysRequest,
): Promise<SyncKeysResponse> {
  const { keys } = ports
  if (keys === undefined) return { kind: "keys_refused", code: "not_launched" }
  switch (request.action) {
    case "pairing_code": {
      const shown = await keys.pairingCode()
      if (!shown.ok) return { kind: "keys_refused", code: shown.reason }
      const { serviceDeviceId, publicKeys } = account.descriptor
      return {
        kind: "pairing_code",
        code: shown.code,
        device: { device_id: serviceDeviceId, sealing_key: publicKeys.sealing },
      }
    }
    case "refresh": {
      const seen = await keys.refresh()
      return seen.ok
        ? { kind: "refreshed", epoch: await keys.openedEpoch() }
        : { kind: "keys_refused", code: seen.reason }
    }
    case "enable":
      return changed(await keys.enable())
    case "confirm_pairing":
      return changed(await keys.confirmPairing())
    case "add":
      return changed(await keys.addDevice(request.device))
    case "remove":
      return changed(await keys.removeDevice(request.deviceId))
  }
}

const changed = (outcome: Awaited<ReturnType<NonNullable<SyncRpcOperation["keys"]>["enable"]>>): SyncKeysResponse =>
  outcome.ok ? { kind: "done" } : { kind: "keys_refused", code: outcome.reason }
