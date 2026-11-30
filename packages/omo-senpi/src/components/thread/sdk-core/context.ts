import { join } from "node:path"

import { createGatewayStore, type GatewayStore } from "../gateway/store"
import type { ProvenanceWorkspaces } from "../gateway/provenance-resolver"
import { createLazyLiveThreadSurface } from "../lazy-live-surface"
import type { ThreadAddressEntry } from "../addressing"
import type { RemoteThreadSurface } from "../remote/ports"
import { createGatewayServices } from "../tools/gateway-services"
import { hostView } from "../tools/internals"
import { UNKNOWN_CALLER, type ThreadHost, type ThreadToolSurfaceOptions } from "../tools/ports"
import { SYSTEM_WAIT_CLOCK, type WaitClock } from "../../call-budget/call-deadline"
import { controlRefusalOf } from "../control/port"
import { guarded, reportUnexpected, thrown } from "./failures"
import { createKeyed } from "./keyed"
import { lazySameDeviceWake } from "../wake/lazy-same-device-wake"
import { THREAD_CLIENT_UNAVAILABLE } from "./failures"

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
  /** Where the engine draws each delivery's id; absent, a random UUID (test seam). */
  readonly deliveryId?: () => string
  /** The clock a control's wait (signal, deadline_ms) reads; absent, the system clock (test seam). */
  readonly waitClock?: WaitClock
  /**
   * Where an unexpected exception goes (security ruling B8): its message and stack reach this port only, never an answer,
   * a stream event or a log line the caller sees. Absent, nothing is written (the CLI's standard error is an output too).
   * A port that wrote the details to a local file answers that file's path, and the fixed message names it.
   */
  readonly onUnexpected?: (error: unknown) => unknown
  /**
   * The account's other devices and its alias registry (the CLI passes the thread client sidecar's `createCliRemoteSurface`):
   * `read` then resolves an address exactly as the agent's `thread_read` does. Absent, it reads this device only; the
   * shipped entry (`extension/thread-sdk.ts`) passes the account surface when its caller passes none (#14616).
   */
  readonly remote?: RemoteThreadSurface
}

/** What every operation of the core shares: the engine host, the gateway store, the tool surface and the pipeline. */
export type ThreadCoreContext = ReturnType<typeof createThreadCoreContext>

export function createThreadCoreContext(options: ThreadCoreOptions) {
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
    ...(options.deliveryId === undefined ? {} : { deliveryId: options.deliveryId }),
    ...(options.onUnexpected === undefined ? {} : { onUnexpected: options.onUnexpected }),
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
  // The shared resolver's context, as far as it is fixed for this SDK instance (the local book each call builds
  // is spread in per call). `self` never resolves for the CLI (UNKNOWN_CALLER), exactly as before.
  const resolveContext = (local: readonly ThreadAddressEntry[]) => ({
    remote: options.remote,
    callerWorkspaceRoot: surface.callerWorkspaceRoot(),
    local,
    callerId: UNKNOWN_CALLER,
  })
  // Every operation's failure mapping, bound to this core's logger port (B8): an unexpected exception reaches it alone.
  const guard = <T>(body: () => Promise<T>) => guarded(body, options.onUnexpected)
  const keyed = createKeyed(store, principal, options.cwd, now, options.onUnexpected)
  const fault = (error: unknown) => thrown(error, options.onUnexpected)
  // A port call's failure that arrives after its wait was lost: a control's typed refusal is an answer no one awaits any
  // more; anything else is unexpected and goes to the logger port (B8).
  const late = (error: unknown): void => {
    if (controlRefusalOf(error) === undefined) reportUnexpected(options.onUnexpected, error)
  }
  const waitClock = options.waitClock ?? SYSTEM_WAIT_CLOCK
  return {
    options,
    principal,
    env,
    host,
    store,
    surface,
    view,
    pipeline,
    controls,
    resolveContext,
    guard,
    fault,
    keyed,
    late,
    waitClock,
  }
}
