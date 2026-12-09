import type { GatewayStore } from "../../thread/gateway/store"
import type { ProvenanceWorkspaces } from "../../thread/gateway/provenance-resolver"
import type { RemoteThreadSurface } from "../../thread/remote/ports"
import type { RootRemoteSource } from "../../thread/remote/root-remote"
import type { SessionCaller } from "../../thread/sdk-core/context"
import type { ThreadCore } from "../../thread/sdk-core"
import type { ThreadHost } from "../../thread/tools/ports"
import type { Endpoint, OmoPrincipal } from "../contract"
import type { UnexpectedPort } from "../unexpected-port"
import type { RuntimeFileLoaders } from "./runtime-file"
import type { waitSignal } from "./wait-signal"
export type ThreadNamespaceOptions = {
  readonly provenanceWorkspaces?: ProvenanceWorkspaces
  readonly engineStatusAll?: () => Promise<string | undefined>
  readonly workerModuleUrl?: string | URL
  readonly makeDeliveryId?: () => string
  readonly firstPromptWaitMs?: number
}

export type ThreadPorts = {
  readonly caller?: Omit<SessionCaller, "id">
  readonly remoteTimers?: Parameters<typeof waitSignal>[1]
  readonly host?: ThreadHost
  readonly store?: GatewayStore
  readonly remote?: RemoteThreadSurface
  readonly now?: () => number
  /**
   * Where an unexpected exception goes (security ruling B8): its message and stack reach this port only, never an answer,
   * a stream event or a log line the caller sees. Absent, nothing is written (the CLI's standard error is an output too).
   * A port that wrote the details to a local file answers that file's path, and the fixed message names it.
   */
  readonly onUnexpected?: UnexpectedPort
}

// A field of the call's input schema the core does not act on yet is answered as not built, never silently dropped; a
// field outside the schema is left to the core, which refuses it by name as invalid_arguments (#14316).
export type FacadeControls = {
  readonly releaseLocated: ThreadCore["releaseRow"]
  readonly handOver: ThreadCore["handOver"]
  readonly setMetadata: ThreadCore["setMetadata"]
  readonly backlog: ThreadCore["backlog"]
}

export type ThreadNamespaceInput = {
  readonly agentDir: string
  readonly cwd: string
  readonly uid: number | string
  readonly user: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly principal: OmoPrincipal
  readonly endpoint?: Endpoint
  /** `remoteSource`: what the core builds its remote surface from when the caller passed no `ports.remote` (the public root only). */
  readonly threads?: ThreadNamespaceOptions & { readonly remoteSource?: RootRemoteSource }
  readonly ports?: ThreadPorts
  /** The public root refuses a module URL that is not an absolute file URL before any effect; the shipped facade does not. */
  readonly checkModuleUrl?: boolean
  /** Loads the thread runtime file; absent, its import-map specifier (test seam: no module mock, no timer). */
  readonly loadThreadsRuntime?: RuntimeFileLoaders["loadThreadsRuntime"]
}
