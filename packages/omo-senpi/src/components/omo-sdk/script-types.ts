import type { DaemonApi } from "./daemon-types"
import type { Endpoint } from "./contract/endpoint"
import type { ShippedOmoSdk } from "./shipped-types"
import type { SyncApi } from "./sync-types"

// What omo-ai/sdk publishes for a script (#15641): the shipped surface, sync and daemon.stopAll, as plain types that resolve
// from omo-ai alone. The rest of the root joins when its rows have plain types too. script-types.test.ts pins both
// against the types the runtime entry is built from.

export type ScriptOmoSdk = ShippedOmoSdk & { readonly sync: SyncApi; readonly daemon: DaemonApi }

export type ScriptOmoSdkOptions = {
  /** The account service origin; else `OMO_SERVICE_API_URL` from `env`, else the production API. */
  readonly api?: string
  /** The sign-in page origin; else `OMO_SERVICE_ACCOUNTS_URL` from `env`, else production. */
  readonly accounts?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly cwd?: string
  /** The agent directory for thread and daemon calls; absent, the canonical one the omo launcher uses. */
  readonly agentDir?: string
  /** The OS account the thread calls act as (a POSIX uid, or a Windows account SID); absent, this process's. */
  readonly uid?: number | string
  readonly user?: string
  /** The home the device service's state dir resolves under; absent, the user's own. */
  readonly home?: string
  /** A non-default engine endpoint, by its paths only (security design 4.4, 5.6). */
  readonly endpoint?: Endpoint
}
