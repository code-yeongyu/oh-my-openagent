import { z } from "zod"
import type { DeviceKeyring } from "@oh-my-opencode/memory-core/keyring"
import type { SyncKeyOperations } from "@oh-my-opencode/memory-core/sync-account-ports"
import { SYNC_KEY_REFUSALS } from "@oh-my-opencode/memory-core/sync-account-ports"
import type { DesktopSyncDescriptor } from "@oh-my-opencode/memory-core/sync-engine"
import type { DesktopSyncOperationHandle } from "./desktopSyncOperation"
import { SyncInteger, syncJson } from "./desktopSyncPortSchema"

const refusal = z.strictObject({ ok: z.literal(false), reason: z.enum(SYNC_KEY_REFUSALS).catch("refused") })
const outcome = z.union([z.strictObject({ ok: z.literal(true) }), refusal])
const codeOutcome = z.union([z.strictObject({ ok: z.literal(true), code: z.string().regex(/^[0-9]{25}$/) }), refusal])
const ownWrap = z.object({
  wrap: z.object({ epoch: SyncInteger, wrapped_key: z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/) }).nullable(),
})

/**
 * Offered only by a desktop that serves the device list and runs each change under the person's own confirmation in the
 * app (`ceremonyIntent`). Both flags come from the descriptor main sends over the private channel.
 */
export const desktopListKeysGuarded = (descriptor: DesktopSyncDescriptor): boolean =>
  descriptor.deviceListKeys === "supported" && descriptor.ceremonyIntent === "enforced"

/** The device-list key operations over one operation's handle; the background account ports never carry them. */
export function desktopSyncKeys(
  operation: Pick<DesktopSyncOperationHandle, "request">,
  call: (data: Readonly<Record<string, unknown>>) => Promise<unknown>,
  keyring: DeviceKeyring,
  descriptor: DesktopSyncDescriptor,
): SyncKeyOperations {
  const run = async (data: Readonly<Record<string, unknown>>) =>
    outcome.parse(await operation.request({ op: "keys", data }))
  return {
    enable: () => run({ op: "enable" }),
    refresh: () => run({ op: "refresh" }),
    pairingCode: async () => codeOutcome.parse(await operation.request({ op: "keys", data: { op: "pairingCode" } })),
    confirmPairing: () => run({ op: "confirmPairing" }),
    addDevice: (device) => run({ op: "addDevice", device }),
    removeDevice: (deviceId) => run({ op: "removeDevice", deviceId }),
    async openedEpoch() {
      const { wrap } = ownWrap.parse(syncJson(await call({ op: "listDeviceKeys" })))
      if (wrap === null) return null
      const opened = await keyring.unseal(new Uint8Array(Buffer.from(wrap.wrapped_key, "base64url")), {
        account: descriptor.accountId,
        epoch: wrap.epoch,
        // A device-list wrap is sealed for the service's device id, not for the chain's principal.
        id: descriptor.serviceDeviceId,
      })
      opened.fill(0)
      return wrap.epoch
    },
  }
}
