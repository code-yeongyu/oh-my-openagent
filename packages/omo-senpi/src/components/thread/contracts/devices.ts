import type { ThreadDataError } from "./results"

// FAP `devices`: the devices a thread can be created on. omo reaches every device of the account through its account
// relay, so each device is one relay device of its own name. Plain types only: omo-ai's published declarations import
// this file and must resolve without typebox (its schema is in ./params).

export type DeviceRelayEntry = {
  readonly name: string
  readonly online: boolean
  readonly platform?: string
}

/** No device id, address or host name: a name, its state, whether it is this machine, and its relay entry. */
export type DeviceEntry = {
  readonly name: string
  readonly state: "online" | "offline"
  readonly local: boolean
  readonly relay: readonly DeviceRelayEntry[]
}

export type DevicesResult =
  | {
      readonly kind: "ok"
      readonly transport: "relay"
      readonly devices: readonly DeviceEntry[]
      /** Why the account's other devices could not be listed: the relay's refusal code. */
      readonly relay_error?: string
    }
  | ThreadDataError
