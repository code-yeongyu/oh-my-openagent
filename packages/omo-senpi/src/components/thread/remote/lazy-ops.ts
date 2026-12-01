import { rowKey } from "@oh-my-opencode/thread-address-core"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import type { RpcRemoteSource, SenpiExtensionAPI } from "../../../extension/types"
import type * as CrossDevice from "./cross-device"
import type * as MonitorSource from "./monitor-source"
import type * as RelayTransport from "./relay-transport"
import type * as RelayControl from "../control/relay-control"
import type * as Receipt from "./receipt"
import type * as ReopenParked from "./reopen-parked"
import type * as HolderRetire from "./holder-retire"
import type * as CloseLocated from "../control/close-located"
import type * as Adopt from "../control/adopt"
import type * as Devices from "../tools/devices"
import type * as LocalEntryPages from "../control/local-entry-pages"
import type * as ReadSlices from "../tools/read-slices"
import type * as PublishedClaims from "../tools/published-claims"
import type { SessionControl } from "../control/port"
import type { DeliveryTransport } from "../gateway/transport"
import type { HolderPort } from "../control/close-located"
import type { RemoteSessionRow, RemoteThreadSurface } from "./ports"

type Runtime = Pick<
  typeof CrossDevice,
  "claimCreatedAlias" | "clearAlias" | "listAcross" | "planCreate" | "renameAlias" | "resolveAlias" | "withAlias"
> &
  Pick<typeof RelayTransport, "createRelayTransport"> &
  Pick<typeof RelayControl, "createRelayControl"> &
  Pick<typeof Receipt, "readReceipt"> &
  Pick<typeof ReopenParked, "reopenParkedRow"> &
  Pick<typeof HolderRetire, "holderPort"> &
  Pick<typeof CloseLocated, "closeLocated"> &
  Pick<typeof Adopt, "adoptLocated"> &
  Pick<typeof Devices, "omoDevices"> &
  Pick<typeof LocalEntryPages, "readLocalEntryPage"> &
  Pick<typeof ReadSlices, "liveReadResult" | "readArgumentsRefusal" | "readLiveSlice" | "readSessionFile"> &
  Pick<typeof PublishedClaims, "publishedClaims"> &
  Pick<typeof MonitorSource, "createRemoteMonitorSource" | "resolveMonitorTarget">

// The cross-device half ships in the thread client sidecar (`#omo-thread-client-runtime`), which every thread
// operation already loads for the live host, so `omo.js` carries none of it.
const runtime = (): Promise<Runtime> => import("#omo-thread-client-runtime")

export const listAcross = async (...args: Parameters<Runtime["listAcross"]>) =>
  await (await runtime()).listAcross(...args)
export const readReceipt = async (...args: Parameters<Runtime["readReceipt"]>) =>
  await (await runtime()).readReceipt(...args)
export const planCreate = async (...args: Parameters<Runtime["planCreate"]>) =>
  await (await runtime()).planCreate(...args)
export const renameAlias = async (...args: Parameters<Runtime["renameAlias"]>) =>
  await (await runtime()).renameAlias(...args)
export const withAlias = async (...args: Parameters<Runtime["withAlias"]>) => await (await runtime()).withAlias(...args)
export const resolveAlias = async (...args: Parameters<Runtime["resolveAlias"]>) =>
  await (await runtime()).resolveAlias(...args)
export const clearAlias = async (...args: Parameters<Runtime["clearAlias"]>) =>
  await (await runtime()).clearAlias(...args)
export const claimCreatedAlias = async (...args: Parameters<Runtime["claimCreatedAlias"]>) =>
  await (await runtime()).claimCreatedAlias(...args)
export const reopenParkedRow = async (...args: Parameters<Runtime["reopenParkedRow"]>) =>
  await (await runtime()).reopenParkedRow(...args)
/** The holder port a close uses (`closeLocated`); each call loads the sidecar's port, which holds no state. */
export const holderPort = (remote: RemoteThreadSurface): HolderPort => ({
  retire: async (device, durableId) => (await runtime()).holderPort(remote).retire(device, durableId),
  control: async (row) => await (await runtime()).holderPort(remote).control(row),
})
/** thread_close's one body (`control/close-located.ts`) loads with the sidecar too: a close is rare and `omo.js` stays small. */
export const closeLocated = async (...args: Parameters<Runtime["closeLocated"]>) =>
  await (await runtime()).closeLocated(...args)
/** threads.adopt's plan (`control/adopt.ts`, #15974) loads with the sidecar too: only an adopt runs it. */
export const adoptLocated = async (...args: Parameters<Runtime["adoptLocated"]>) =>
  await (await runtime()).adoptLocated(...args)
/** FAP `devices` (`tools/devices.ts`) loads with the sidecar too: it reads the relay, which the sidecar holds. */
export const omoDevices = async (...args: Parameters<Runtime["omoDevices"]>) =>
  await (await runtime()).omoDevices(...args)
/** A thread_read page of this device's engine, through the tail reader the other-device leg uses (#14951). */
export const readLocalEntryPage = async (...args: Parameters<Runtime["readLocalEntryPage"]>) =>
  await (await runtime()).readLocalEntryPage(...args)
/** thread_read's slice (`tools/read-slices.ts`: the reader, item ids, `after`) loads with the sidecar too (#14951). */
export const readArgumentsRefusal = async (...args: Parameters<Runtime["readArgumentsRefusal"]>) =>
  (await runtime()).readArgumentsRefusal(...args)
export const readLiveSlice = async (...args: Parameters<Runtime["readLiveSlice"]>) =>
  await (await runtime()).readLiveSlice(...args)
export const liveReadResult = async (...args: Parameters<Runtime["liveReadResult"]>) =>
  (await runtime()).liveReadResult(...args)
export const readSessionFile = async (...args: Parameters<Runtime["readSessionFile"]>) =>
  (await runtime()).readSessionFile(...args)
/** thread_list's silent-endpoint fallback (#16025) runs only when a listed host is silent; it loads with the sidecar. */
export const publishedClaims = async (...args: Parameters<Runtime["publishedClaims"]>) =>
  await (await runtime()).publishedClaims(...args)
export const resolveMonitorTarget = async (...args: Parameters<Runtime["resolveMonitorTarget"]>) =>
  await (await runtime()).resolveMonitorTarget(...args)

/** The relay transport lives in the sidecar too; it is built once per composition, on the first delivery, and keeps its state. */
export const createRelayTransport = (
  options: Parameters<Runtime["createRelayTransport"]>[0],
): DeliveryTransport & { readonly dispose: () => void } => {
  let built: Promise<DeliveryTransport & { readonly dispose: () => void }> | undefined
  return {
    deliver: async (delivery) => {
      // Only a failed sidecar load is retried; a delivery that throws keeps the instance and its receipt notes.
      built ??= runtime()
        .then((loaded) => loaded.createRelayTransport(options))
        .catch((error: unknown) => {
          built = undefined
          throw error
        })
      return await (await built).deliver(delivery)
    },
    // Stops the background re-sends of held deliveries; a transport never built has none.
    dispose: () => {
      built?.then((transport) => transport.dispose()).catch(() => undefined)
    },
  }
}

/** The control of a thread on another device, from the sidecar; its identity is the listing row's key (as the sidecar's), read with no load. */
export const createRelayControl = (remote: RemoteThreadSurface, row: RemoteSessionRow): SessionControl => {
  const built = runtime().then((loaded) => loaded.createRelayControl(remote, row))
  return {
    thread_id: rowKey(row),
    device: row.device,
    // #13304: printed by thread_read; another device's own text.
    title: escapeForDisplay(row.title),
    visible: async () => await (await built).visible(),
    interrupt: async (turnId) => await (await built).interrupt(turnId),
    close: async (options) => await (await built).close(options),
    unload: async (options) => await (await built).unload(options),
    setName: async (name) => await (await built).setName(name),
    getAvailableModels: async (options) => await (await built).getAvailableModels(options),
    getModelState: async () => await (await built).getModelState(),
    setModel: async (provider, id, options) => await (await built).setModel(provider, id, options),
    getAvailableThinkingLevels: async () => await (await built).getAvailableThinkingLevels(),
    setThinkingLevel: async (level) => await (await built).setThinkingLevel(level),
    getMessages: async () => await (await built).getMessages(),
    readEntryPage: async (read) => await (await built).readEntryPage(read),
    waitSettled: async (timeoutMs, signal) => await (await built).waitSettled(timeoutMs, signal),
    running: async () => await (await built).running(),
    setArchived: async (archived) => await (await built).setArchived(archived),
    listed: async (archived) => await (await built).listed(archived),
  }
}

/**
 * monitor({type: "rpc", target: "<device>/<session>"}): an engine with senpi's remote-target seam (#12719) gets this
 * device's sessions on other devices as monitor targets; an older one keeps local targets only (false). The sidecar
 * loads on the first remote target a monitor arms.
 */
export function registerRemoteMonitorTargets(
  pi: Pick<SenpiExtensionAPI, "registerRpcRemoteSource">,
  remote: RemoteThreadSurface,
): boolean {
  if (typeof pi.registerRpcRemoteSource !== "function") return false
  const source: RpcRemoteSource = {
    open: async (...args) => await (await runtime()).createRemoteMonitorSource(remote).open(...args),
  }
  pi.registerRpcRemoteSource(source)
  return true
}
