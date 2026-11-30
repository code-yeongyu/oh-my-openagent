// The start half of the memory sync runner (sync-runner.ts): resolving a repo's account session, opening and starting
// its engine, watching its HEAD reflog, and handing the pass to launchStart (deadline and deferred retry). The held-repo
// lifecycle (acquire, release, idling, resuming) stays in the runner, which passes the shared registries in.

import { watch } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import type { MemoryIdentityPaths } from "@oh-my-opencode/memory-core"
import type { DeviceSync, OpenDeviceSyncOptions, SyncSession } from "@oh-my-opencode/memory-core/sync-engine"

import { isSyncConfigError, SYNC_CONFIG_INVALID, type SyncConfigVariable } from "./sync-config-error"
import type { SyncRunnerOptions, SyncRunnerTimers } from "./sync-runner"
import { isSyncSessionDeferred } from "./sync-session-deferred"
import {
  type AbandonedStarts,
  abandonedStartsOf,
  type HeldStart,
  launchStart,
  type StartPassHooks,
} from "./sync-start-launch"

/** The one line a runner logs when this device has no session to sync with (no network, no state). */
export const SYNC_IDLE_NO_DEVICE_SESSION = "sync idle: no device session"

/** The status of a repo whose sync engine could not be loaded (the packaged sidecar is missing or broken). */
export const SYNC_UNAVAILABLE = "sync-unavailable"

export interface SyncUnavailableStatus {
  readonly kind: typeof SYNC_UNAVAILABLE
  readonly reason: string
}

/** The status of a repo whose sync is off because a configuration value the user set is invalid. */
export interface SyncConfigInvalidStatus {
  readonly kind: typeof SYNC_CONFIG_INVALID
  readonly variable: SyncConfigVariable
  readonly reason: string
}

/** Thrown by a session resolver whose own packaged sidecar would not load; reported like the engine sidecar. */
export class SyncSidecarUnavailableError extends Error {
  constructor(
    readonly sidecar: string,
    cause: unknown,
  ) {
    super(`the ${sidecar} sidecar could not be loaded: ${String(cause)}`, { cause })
    this.name = "SyncSidecarUnavailableError"
  }
}

export type SyncRuntime = Pick<typeof import("#omo-memory-sync-runtime"), "openDeviceSync">

/**
 * A device's account session. `deviceName` maps a sync principal to the name the account's device
 * list gives it; the device sign-in resolver supplies it, and the memory notice shows the name.
 */
export interface DeviceSyncSession extends SyncSession {
  readonly deviceName?: (principal: string) => string | undefined
  /** Registers a callback for the moment this device's sign-in ends (signed out, or revoked). */
  readonly onEnded?: (notify: () => void) => void
  /** Whether memory sync was turned off on this device since the session opened (#14093). */
  readonly turnedOff?: () => Promise<boolean>
}

/** What makes a memory one space on every device (sync-design section 3). */
export interface SyncSpaceInputs {
  readonly profile: string | null
  readonly projectDir: string
}

export interface SyncSessionRequest {
  readonly identity: string
  readonly paths: MemoryIdentityPaths
  readonly space: SyncSpaceInputs
}

/** A session; null when the device is signed out; `idle` when it is signed in but cannot sync yet. */
export type SyncSessionResolution = DeviceSyncSession | { readonly idle: string } | null

export type SyncSessionResolver = (request: SyncSessionRequest) => Promise<SyncSessionResolution>

/** The line a runner logs when the device is signed in but has not joined the account's memory. */
export const SYNC_IDLE_NOT_JOINED = "sync idle: this device has not joined the account's memory"

/** The line a runner logs when memory sync is turned off on this device (#14093). */
export const SYNC_IDLE_TURNED_OFF = "sync idle: memory sync is turned off on this device"

/** A resolver for a client with no device sign-in at all. */
const noAccountSession: SyncSessionResolver = async () => null

export type HeadWatch = (gitDir: string, onChange: () => void, warn: (message: string) => void) => () => void

type FSWatcher = ReturnType<typeof watch>
type WatchFile = (path: string, options: { readonly persistent: boolean }, listener: () => void) => FSWatcher

export function watchHeadLog(
  gitDir: string,
  onChange: () => void,
  warn: (message: string) => void,
  watchFile: WatchFile = watch,
): () => void {
  let watcher: FSWatcher
  try {
    watcher = watchFile(join(gitDir, "logs", "HEAD"), { persistent: false }, onChange)
  } catch (error) {
    warn(
      `memory sync: cannot watch ${join(gitDir, "logs", "HEAD")} for local commits (${String(error)}); local edits sync on the next stream event or restart`,
    )
    return () => undefined
  }
  watcher.on("error", (error) => warn(`memory sync: the HEAD reflog watch stopped (${String(error)})`))
  return () => watcher.close()
}

export interface Running {
  readonly device: DeviceSync
  readonly unwatch: () => void
  readonly turnedOff: (() => Promise<boolean>) | undefined
}

export type HeldOutcome = Running | SyncUnavailableStatus | SyncConfigInvalidStatus

/** What relaunching a repo's start needs (#14093 resumeIdle). */
export interface RepoStart {
  readonly identity: string
  readonly paths: MemoryIdentityPaths
  readonly space: SyncSpaceInputs
}

export type Held = HeldStart<HeldOutcome> & RepoStart

/** What a runner shares with its launcher: the registries both halves read and the lifecycle steps a start reports to. */
export interface RepoLauncherDeps {
  readonly options: SyncRunnerOptions
  readonly timers: SyncRunnerTimers
  readonly repos: Map<string, Held>
  readonly nameLookups: Map<string, (principal: string) => string | undefined>
  readonly abandoned: Map<string, AbandonedStarts>
  readonly endSession: (identity: string, repo: string) => Promise<void>
  readonly recheckThenReport: (identity: string, repo: string, onlyIfStopped: boolean) => void
}

/** Builds the runner's `launch`: one start pass per call, registered by launchStart under the repo. */
export function createRepoLauncher(deps: RepoLauncherDeps) {
  const { options, timers, repos, nameLookups, abandoned, endSession, recheckThenReport } = deps
  const resolveSession = options.resolveSession ?? noAccountSession
  // The engine (and the Loro wasm under it) loads only once a device has an account session.
  const loadRuntime = options.loadRuntime ?? (() => import("#omo-memory-sync-runtime"))
  const open = options.open ?? (async (o: OpenDeviceSyncOptions) => (await loadRuntime()).openDeviceSync(o))
  const watchHead = options.watchHead ?? watchHeadLog
  const { logger } = options

  const start = async (
    identity: string,
    paths: MemoryIdentityPaths,
    space: SyncSpaceInputs,
    hooks: StartPassHooks,
  ): Promise<Running | SyncUnavailableStatus | SyncConfigInvalidStatus | null> => {
    let resolved: SyncSessionResolution
    hooks.stage("account read")
    try {
      resolved = await resolveSession({ identity, paths, space })
    } catch (error) {
      if (isSyncSessionDeferred(error)) {
        hooks.deferred(error.message, error.wake)
        return null
      }
      if (isSyncConfigError(error)) {
        logger.error(`memory sync is off: ${error.message}`, {
          identity,
          code: SYNC_CONFIG_INVALID,
          variable: error.variable,
        })
        return { kind: SYNC_CONFIG_INVALID, variable: error.variable, reason: error.message }
      }
      if (!(error instanceof SyncSidecarUnavailableError)) throw error
      logger.warn(`memory sync unavailable: the ${error.sidecar} sidecar could not be loaded`, {
        identity,
        code: SYNC_UNAVAILABLE,
        reason: error.message,
      })
      return { kind: SYNC_UNAVAILABLE, reason: error.message }
    }
    if (resolved === null) {
      logger.info(SYNC_IDLE_NO_DEVICE_SESSION, { identity })
      return null
    }
    if ("idle" in resolved) {
      if (resolved.idle === "sync_off") logger.info(SYNC_IDLE_TURNED_OFF, { identity })
      else logger.info(SYNC_IDLE_NOT_JOINED, { identity, reason: resolved.idle })
      return null
    }
    const session = resolved
    if (session.deviceName !== undefined) nameLookups.set(identity, session.deviceName)
    hooks.stage("engine open")
    if (hooks.replaced()) return null
    if (options.open === undefined) {
      // A missing or unloadable sidecar is an install defect, not a sync failure: report it as a
      // typed status and keep the session running without sync.
      const loaded = await loadRuntime().then(
        () => null,
        (error: unknown) => String(error),
      )
      if (loaded !== null) {
        logger.warn("memory sync unavailable: the sync engine sidecar could not be loaded", {
          identity,
          code: SYNC_UNAVAILABLE,
          reason: loaded,
        })
        return { kind: SYNC_UNAVAILABLE, reason: loaded }
      }
    }
    const device = await open({
      repoDir: paths.repo,
      stateDir: join(paths.runtime, "sync-device"),
      locksDir: paths.locks,
      session,
      // A failed cycle comes at warn so it shows where the person and a harness look; routine lines stay at info.
      log: (line, level) => (level === "warn" ? logger.warn(line, { identity }) : logger.info(line, { identity })),
      // After this device is turned off by another OmO process, the service refuses its running engine: on that
      // refusal (a repeat of a refusal already shown is no status change, #14150) and on any status change, check
      // the switch and go idle first, so readers see a device that does not sync instead of a failure.
      ...(session.turnedOff === undefined
        ? options.onStatusChange === undefined
          ? {}
          : { onStatusChange: () => options.onStatusChange?.(paths.repo) }
        : {
            onStatusChange: () => recheckThenReport(identity, paths.repo, false),
            onServiceRefused: () => recheckThenReport(identity, paths.repo, true),
          }),
    })
    if (device === null) {
      // The lease may be held by this process's own replaced start, which is still finishing: retry, never idle.
      if (hooks.ownStartInFlight()) {
        hooks.deferred("an earlier start of this memory's sync is still finishing.")
        return null
      }
      logger.info("memory sync idle: another OmO process on this device is syncing this memory", { identity })
      return null
    }
    // A pass replaced at its deadline that opens its engine late never starts it: the fresh pass owns the repo.
    if (hooks.replaced()) {
      await device.close()
      return null
    }
    device.engine.start()
    const unwatch = watchHead(
      join(paths.repo, ".git"),
      () => device.notifyLocalCommit(),
      (message) => logger.warn(message, { identity }),
    )
    session.onEnded?.(() => void endSession(identity, paths.repo))
    // A watch is armed some time after it is created (measured: an append right after creation was
    // missed 9 times in 30, every later one delivered). One debounced local-commit cycle covers a
    // commit that landed in that window.
    device.notifyLocalCommit()
    return { device, unwatch, turnedOff: session.turnedOff }
  }

  const launch = (identity: string, paths: MemoryIdentityPaths, space: SyncSpaceInputs, users: number): Held => {
    // Every pass launchStart puts in the registry carries its start, so resumeIdle can relaunch it (#14093).
    const withStart = (held: HeldStart<HeldOutcome>): Held => Object.assign(held, { identity, paths, space })
    return withStart(
      launchStart(
        {
          logger,
          identity,
          start: (hooks) => start(identity, paths, space, hooks),
          running: (outcome) => "device" in outcome,
          discard: async (outcome) => {
            if (!("device" in outcome)) return
            outcome.unwatch()
            await outcome.device.close()
          },
          current: (held) => repos.get(paths.repo) === held,
          replace: (next) => repos.set(paths.repo, withStart(next)),
          abandoned: abandonedStartsOf(abandoned, paths.repo),
          deferredRetryMs: options.deferredRetryMs,
          startPassDeadlineMs: options.startPassDeadlineMs,
          timers,
        },
        users,
      ),
    )
  }

  return launch
}
