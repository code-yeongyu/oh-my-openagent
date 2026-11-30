// The devices namespace's types, alone so a published type can name them without its implementation (omo-ai/sdk,
// #15641).
import type { Timers } from "@oh-my-opencode/device-service-core/device-service"
import type { LiveDevice } from "@oh-my-opencode/account-core/live-device"
import type { OmoResult } from "../result"

export type { LiveDevice }

/**
 * A device as this machine's device service lists it. The device service's roster has no `createdAt`, `machineBound` or
 * `syncing`; those are the account view's (`account.devices`).
 */
export type ListedDevice = Omit<LiveDevice, "createdAt" | "machineBound" | "syncing">

export type DevicesApi = {
  /** The account's devices as this machine's device service lists them, this device `current`. */
  readonly list: () => Promise<OmoResult<readonly ListedDevice[]>>
  /** Renames a device of this account and answers it as the account lists it afterwards. */
  readonly rename: (
    target: { readonly id: string; readonly name: string },
    options?: { readonly signal?: AbortSignal },
  ) => Promise<OmoResult<LiveDevice>>
}

export type DeviceListing = {
  readonly stateDir: () => string | undefined
  readonly timers?: Timers
}
