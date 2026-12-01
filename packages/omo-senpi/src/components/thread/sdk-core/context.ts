import { join } from "node:path"

import type { DeviceService, RemoteAttach, RemoteClientDeps } from "../../remote"

import { createGatewayStore, type GatewayStore } from "../gateway/store"
import type { ProvenanceWorkspaces } from "../gateway/provenance-resolver"
import { createLazyLiveThreadSurface } from "../lazy-live-surface"
import type { RemoteThreadSurface } from "../remote/ports"
import { createRootRemoteSurface, type RootRemoteSource } from "../remote/root-remote"
import { createGatewayServices } from "../tools/gateway-services"
import { hostView } from "../tools/internals"
import { UNKNOWN_CALLER, type ThreadHost, type ThreadToolSurfaceOptions } from "../tools/ports"
import { lazySameDeviceWake } from "../wake/lazy-same-device-wake"
import { THREAD_CLIENT_UNAVAILABLE } from "../errors"
import { loadRefusalTexts, refusalTextsLoaded } from "../refusal-texts"
import { guarded, thrown } from "./failures"
import { createKeyed } from "./keyed"
import type { UnexpectedPort } from "../../omo-sdk/unexpected-port"

export type ThreadCoreOptions = {
  readonly agentDir: string
  /** The caller's working directory: the workspace a call without `all_scope` is scoped to. */
  readonly cwd: string
  /** The OS account: a POSIX uid, or a Windows account SID. */
  readonly uid: number | string
  readonly user: string
  readonly env?: Readonly<Record<string, string | undefined>>
  /**
   * The caller's `provenance.workspaces` table. The SDK is a standalone build that does not read omo.json itself;
   * without a table, sends are classified by the caller's environment (`OMO_PROVENANCE_*`) and git owner only.
   */
  readonly provenanceWorkspaces?: ProvenanceWorkspaces
  /** The engine's `host status --all --include-workers --json` stdout; the caller owns how the engine is run. */
  readonly engineStatusAll?: () => Promise<string | undefined>
  /** Where the store worker sidecar is resolved from when this SDK is not loaded from `omo.js`. */
  readonly workerModuleUrl?: string | URL
  readonly host?: ThreadHost
  readonly store?: GatewayStore
  /** How long a create waits for its first prompt to start on this device; absent, FIRST_PROMPT_START_WAIT_MS (test seam). */
  readonly firstPromptWaitMs?: number
  readonly now?: () => number
  /** Where an unexpected exception goes (security ruling B8); absent, nowhere. Never part of an answer. */
  readonly onUnexpected?: UnexpectedPort
  /**
   * The account's other devices and its alias registry (the CLI passes the thread client sidecar's `createCliRemoteSurface`):
   * `read` then resolves an address exactly as the agent's `thread_read` does. Absent, it reads this device only; the
   * shipped entry (`extension/thread-sdk.ts`) passes the account surface when its caller passes none (#14616).
   */
  readonly remote?: RemoteThreadSurface
  /** The SDK root's account and device service (#15689): with no `remote`, the core builds its surface from it. */
  readonly remoteSource?: RootRemoteSource
  /** The clock a session on this device is followed and attached on (the root's remote clock); real timers when absent. */
  readonly remoteTimers?: RemoteClientDeps<DeviceService, RemoteAttach>["timers"]
}

/** What every operation of the core shares: the engine host, the gateway store, the tool surface and the pipeline. */
export type ThreadCoreContext = ReturnType<typeof createThreadCoreContext>

export function createThreadCoreContext(given: ThreadCoreOptions) {
  const built =
    given.remote === undefined && given.remoteSource !== undefined
      ? createRootRemoteSurface(given.remoteSource, { kind: "cli", uid: String(given.uid) })
      : undefined
  // Every operation reads the surface from `options.remote`, and dispose closes it there, the root's own included.
  const options: ThreadCoreOptions = built === undefined ? given : { ...given, remote: built }
  const principal = `cli:${options.uid}`
  const env = { ...(options.env ?? process.env), OMO_CODING_AGENT_DIR: options.agentDir }
  const engineStatusAll = options.engineStatusAll
  // The thread client loads from its sidecar (`#omo-thread-client-runtime`) on the first host operation, the same file
  // the agent's thread component and the thread SDK load, so a bundle of this core keeps it out (P1b size ruling).
  const host =
    options.host ??
    createLazyLiveThreadSurface(undefined, {
      env,
      loadFailure: () => new Error(THREAD_CLIENT_UNAVAILABLE),
      ...(engineStatusAll === undefined
        ? {}
        : {
            statusAll: async () =>
              (await import("#omo-thread-client-runtime")).parseHostStatusAll(await engineStatusAll()),
          }),
    })
  const store =
    options.store ??
    createGatewayStore({
      agentDir: options.agentDir,
      ...(options.workerModuleUrl === undefined ? {} : { workerModuleUrl: options.workerModuleUrl }),
    })
  const now = options.now ?? store.now
  const workspaces = options.provenanceWorkspaces
  const surface: ThreadToolSurfaceOptions = {
    host,
    store,
    env,
    ...(workspaces === undefined ? {} : { loadProvenanceWorkspaces: () => workspaces }),
    stateDirectory: options.agentDir,
    sessionsDirectory: () => join(options.agentDir, "sessions"),
    callerSessionId: () => UNKNOWN_CALLER,
    callerWorkspaceRoot: () => options.cwd,
    now,
    sameDeviceWake: lazySameDeviceWake({
      options: {},
      store,
      agentDir: () => options.agentDir,
      sessionsDirectory: () => join(options.agentDir, "sessions"),
      cwd: () => options.cwd,
      warn: (line) => process.stderr.write(`${line}\n`),
    }),
  }
  const view = () => hostView(surface)
  const { pipeline } = createGatewayServices(
    { ...surface, ...(options.remote === undefined ? {} : { remote: options.remote }) },
    () => hostView(surface, { offline: true }),
  )
  const controls: ThreadToolSurfaceOptions = {
    ...surface,
    ...(options.remote === undefined ? {} : { remote: options.remote }),
  }
  // Every operation's failure mapping, bound to this core's logger port (B8): an unexpected exception reaches it alone.
  // Each operation loads the refusal templates first (#15812), so a refusal it renders is synchronous.
  const guard = <T>(body: () => Promise<T>) =>
    guarded(
      refusalTextsLoaded()
        ? body
        : async () => {
            await loadRefusalTexts()
            return await body()
          },
      options.onUnexpected,
    )
  const fault = (error: unknown) => thrown(error, options.onUnexpected)
  const keyed = createKeyed(store, principal, now, options.onUnexpected)
  return { options, principal, env, host, store, surface, view, pipeline, controls, guard, fault, keyed }
}
