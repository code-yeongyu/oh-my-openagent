import {
  connect as rawConnect,
  connectMachineHub as rawConnectMachineHub,
  type BunshinClient,
  type BunshinConnectOptions,
  type ConnectMachineHubOptions,
  type StandaloneMachineHub,
} from "../../../../vendor/bunshin-ts/index.js"

import { typedClient, typedHub } from "./bunshin-ts-typed-machine"

export * from "../../../../vendor/bunshin-ts/index.js"
export { createRelayTransport, relayStatus, RelayTransportError } from "../../../../vendor/bunshin-ts-relay/index.js"
export { BunshinSessionError, pickTransport } from "./bunshin-ts-pick-transport"
export { bunshin } from "./bunshin-ts-default-client"
export type * from "./bunshin-ts-pick-transport"

export const connect = (options: BunshinConnectOptions): Promise<BunshinClient> =>
  rawConnect(options).then((client) => typedClient(client))

export const connectMachineHub = (options: ConnectMachineHubOptions): Promise<StandaloneMachineHub> =>
  rawConnectMachineHub(options).then((hub) => typedHub(hub))

declare const OMO_SENPI_PACKAGE_VERSION: string
export const SDK_VERSION = typeof OMO_SENPI_PACKAGE_VERSION === "undefined" ? "dev" : OMO_SENPI_PACKAGE_VERSION
