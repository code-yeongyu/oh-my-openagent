// The public surface of `omo-ai/sdk` (#15641). script/build-remote-sdk.ts emits the published declarations from this
// file, so they reach only the omo SDK's plain leaf types, never the root's contract or a launcher core: every import
// here is type-only. sdk.ts supplies the runtime value; test/sdk-entry.test.ts pins that it satisfies this declaration.
import type { ScriptOmoSdk, ScriptOmoSdkOptions } from "../omo-senpi/src/components/omo-sdk/script-types.ts"

export type { AccountApi } from "../omo-senpi/src/components/omo-sdk/account/types.ts"
export type { ConfigApi } from "../omo-senpi/src/components/omo-sdk/config/types.ts"
export type { Endpoint } from "../omo-senpi/src/components/omo-sdk/contract/endpoint.ts"
export type { OmoFailure, OmoValue } from "../omo-senpi/src/components/omo-sdk/contract/failure.ts"
export type { DeviceServiceApi } from "../omo-senpi/src/components/omo-sdk/device-service/types.ts"
export type { DevicesApi } from "../omo-senpi/src/components/omo-sdk/devices/types.ts"
export type * from "../omo-senpi/src/components/omo-sdk/sync-types.ts"

export type OmoSdk = ScriptOmoSdk
export type OmoSdkOptions = ScriptOmoSdkOptions

/** @public The omo SDK root as the person or script running it, with the cores this package ships. */
export declare const createOmoSdk: (options?: OmoSdkOptions) => OmoSdk
