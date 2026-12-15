// The registration-time half of the engine's one memory-sync selection (account-transport-api v11 section 7.3), the
// only part omo.js carries: classify the launch and provide each session Worker its port synchronously, before any
// session Worker starts. The channel claim, each Worker port's answer, the account source and the desktop account load
// from the `#omo-device-account-runtime` sidecar: once a launch declared memory-sync, a Worker spawns, or a sync resolves.
// senpi's CLI entry captures the private-descriptor table onto a global symbol before any extension loads (senpi#4749),
// so the launch is classified from that captured table instead of a bundled copy of senpi's capture module; only the
// sidecar's claim bundles `#senpi-private-fds`, and it reads the same global. When no host CLI captured the table,
// registration moves it off process.env until that claim captures it (#12057).

import { isMainThread } from "node:worker_threads"
import { provideSessionWorkerData } from "@code-yeongyu/senpi/session-worker-data"
import {
  type BootstrapTimer,
  type HostMemorySync,
  type MemorySyncSelection,
  MEMORY_SYNC_WORKER_DATA,
  selectHostMemorySyncSource,
} from "../desktop-sync/hostSelection"
import { deferUncapturedPrivateTable, launchCarriedPrivateTable } from "../desktop-sync/launchClassification"
import { SyncSidecarUnavailableError } from "../sync-runner"
import type { DeviceAccountSource } from "./account-source"
import type * as AccountRuntime from "./account-runtime"

export type DeviceAccountRuntimeModule = Pick<
  typeof AccountRuntime,
  "claimInheritedDesktopSync" | "selectedAccountSource" | "serveWorkerPort" | "workerMemorySyncSelection"
>

const importDeviceAccountRuntime = (): Promise<DeviceAccountRuntimeModule> => import("#omo-device-account-runtime")
// The host this process provided to senpi's worker-data registry. It lives on globalThis beside the host selection it
// guards: senpi's registry is process-wide, and an extension hot reload re-evaluates this module, so a module-local
// guard would provide the same name a second time.
const PROVIDED_HOST_KEY = Symbol.for("omo.memory-sync.worker-data-provided.v1")
type ProvidedHostGlobal = typeof globalThis & { [PROVIDED_HOST_KEY]?: HostMemorySync }

/**
 * The name is omo's own, so a provider registered before this module's guard existed is most often an earlier omo build
 * in this same process (an in-place update hot-reloaded omo.js) and only a restart replaces it. It stays a bootstrap
 * failure either way: the message names the likely cause and the remedy, and keeps the original text (#13101 review).
 */
function providerConflict(error: unknown): unknown {
  if (!(error instanceof Error) || !error.message.includes("already provided")) return error
  return new Error(
    `${error.message}. If omo was just updated in place, an earlier omo build in this process already registered memory sync: restart the session to load the new one.`,
    { cause: error },
  )
}

/**
 * The thread's one account source: on the main thread it selects once per process and provides the Worker port; in a
 * session Worker it reads the port the host issued. The CLI credential source is built only for a CLI selection.
 */
export function selectedDeviceAccountSource(
  {
    bootstrapTimer,
    ...options
  }: Parameters<DeviceAccountRuntimeModule["selectedAccountSource"]>[1] & {
    /** The memory-sync bootstrap bounds' clock (hostSelection.ts); production leaves it unset. */
    readonly bootstrapTimer?: BootstrapTimer | undefined
  },
  importRuntime: () => Promise<DeviceAccountRuntimeModule> = importDeviceAccountRuntime,
): DeviceAccountSource {
  let pending: Promise<DeviceAccountRuntimeModule> | undefined
  // A failed load is not cached, so the next resolve retries.
  const runtime = (): Promise<DeviceAccountRuntimeModule> =>
    (pending ??= importRuntime().catch((error: unknown) => {
      pending = undefined
      throw new SyncSidecarUnavailableError("device account", error)
    }))
  let selection: () => Promise<MemorySyncSelection>
  if (isMainThread) {
    deferUncapturedPrivateTable()
    const provided = globalThis as ProvidedHostGlobal
    const host =
      provided[PROVIDED_HOST_KEY] ??
      selectHostMemorySyncSource({
        declared: launchCarriedPrivateTable,
        sidecar: runtime,
        ...(bootstrapTimer && { timer: bootstrapTimer }),
      })
    // A duplicate/late provider from anyone else is a bootstrap failure, not an unavailable account.
    if (provided[PROVIDED_HOST_KEY] === undefined) {
      try {
        provideSessionWorkerData(MEMORY_SYNC_WORKER_DATA, host.workerData)
      } catch (error) {
        throw providerConflict(error)
      }
      provided[PROVIDED_HOST_KEY] = host
    }
    selection = () => host.selection
  } else {
    selection = () => runtime().then((loaded) => loaded.workerMemorySyncSelection())
  }
  let source: DeviceAccountSource | undefined
  return async () => {
    const loaded = await runtime()
    source ??= loaded.selectedAccountSource(selection, options)
    return source()
  }
}
