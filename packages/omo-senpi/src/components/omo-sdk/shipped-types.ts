import type { AccountApi } from "./account/types"
import type { ConfigApi } from "./config/types"
import type { DeviceServiceApi } from "./device-service/types"
import type { DevicesApi } from "./devices/types"

/** The surface `OMO_SDK_ROOT` shipped, with its own result types; its signatures come first, so they keep resolving. */
export type ShippedOmoSdk = {
  readonly account: AccountApi
  readonly devices: DevicesApi
  readonly deviceService: DeviceServiceApi
  readonly config: ConfigApi
  /** Aborts requests in flight; later account and device calls answer `internal_error`. */
  readonly close: () => void
}
