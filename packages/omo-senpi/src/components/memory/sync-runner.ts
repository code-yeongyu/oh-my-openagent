// End-to-end encrypted memory sync for bound sessions. Every session bound to one memory
// repository shares one engine (a refcount per repo); the last release closes it. The engine runs
// only when `memory.sync.enabled` is on AND the account session exists: the device is signed in
// and has joined the account's memory (device-session/resolver.ts). Signed out, or signed in but
// not joined, the runner stays idle and opens nothing. Local commits from any writer -
// memory tools, reflection merges, a person's git commit - reach the engine through a watch on the
// repository's HEAD reflog.

import type { MemoryIdentityPaths } from "@oh-my-opencode/memory-core"
import type { DeviceSync, EngineStatus, OpenDeviceSyncOptions } from "@oh-my-opencode/memory-core/sync-engine"

import type { ComponentLogger } from "../../extension/types"
import { raceDeadline } from "./sync-deadline"
import {
  createRepoLauncher,
  type HeadWatch,
  type Held,
  type Running,
  SYNC_IDLE_NO_DEVICE_SESSION,
  SYNC_IDLE_TURNED_OFF,
  type SyncConfigInvalidStatus,
  type SyncRuntime,
  type SyncSessionResolver,
  type SyncSpaceInputs,
  type SyncUnavailableStatus,
} from "./sync-runner-launch"
import type { AbandonedStarts } from "./sync-start-launch"

export {
  type DeviceSyncSession,
  noAccountSession,
  SYNC_IDLE_NO_DEVICE_SESSION,
  SYNC_IDLE_NOT_JOINED,
  SYNC_IDLE_TURNED_OFF,
  SYNC_UNAVAILABLE,
  type SyncConfigInvalidStatus,
  SyncSidecarUnavailableError,
  type SyncRuntime,
  type SyncSessionRequest,
  type SyncSessionResolution,
  type SyncSessionResolver,
  type SyncSpaceInputs,
  type SyncUnavailableStatus,
  watchHeadLog,
} from "./sync-runner-launch"

/** The error code a runner logs when a previous engine for the repo did not close within the bound. */
export const SYNC_CLOSE_WAIT_EXCEEDED = "sync-close-wait-exceeded"
const CLOSE_WAIT_MS = 10_000

/** The warning a release logs when its engine did not upload this session's changes within the shutdown bound (#15646). */
export const SYNC_SHUTDOWN_FLUSH_EXCEEDED = "sync-shutdown-flush-exceeded"

export { SYNC_CONFIG_INVALID } from "./sync-config-error"

export interface SyncRunnerOptions {
  readonly logger: Pick<ComponentLogger, "info" | "warn" | "error">
  readonly resolveSession?: SyncSessionResolver
  readonly open?: (options: OpenDeviceSyncOptions) => Promise<DeviceSync | null>
  /** Loads the engine sidecar; the default is the packaged `#omo-memory-sync-runtime` import. */
  readonly loadRuntime?: () => Promise<SyncRuntime>
  readonly watchHead?: HeadWatch
  /** Called with the repo whose sync failure status appeared, changed kind or cleared. */
  readonly onStatusChange?: (repo: string) => void
  /** How long an acquire waits for the repo's previous engine to close; default 10 s. */
  readonly closeWaitMs?: number
  /** Initial retry delay for a deferred session (keychain dialog, memory repo not created); default 15 s, doubling to a five-minute cap. */
  readonly deferredRetryMs?: number
  /** How long one start pass may run before it is replaced by a retry; default 120 s. */
  readonly startPassDeadlineMs?: number
  /** The runner's own timers (retry delay, close wait); the process's timers by default. Tests count these, not every timer. */
  readonly timers?: SyncRunnerTimers
}

export interface SyncRunnerTimers {
  readonly setTimeout: (run: () => void, ms: number) => ReturnType<typeof setTimeout>
  readonly clearTimeout: (handle: ReturnType<typeof setTimeout> | undefined) => void
}

const PROCESS_TIMERS: SyncRunnerTimers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle),
}

export interface SyncRunner {
  acquire(
    identity: string,
    paths: MemoryIdentityPaths,
    settings: { readonly enabled: boolean },
    space?: SyncSpaceInputs,
  ): Promise<void>
  /**
   * Drops one session's hold on the repo; the last one closes its engine after uploading any local commit it has not
   * pushed yet (#15646). With `flushWithinMs` the release returns by then at the latest: an engine still uploading is
   * logged as SYNC_SHUTDOWN_FLUSH_EXCEEDED and keeps going while the process lives; what it does not finish uploads on
   * the next start.
   */
  release(repo: string, options?: { readonly flushWithinMs?: number }): Promise<void>
  /**
   * Closes the engine of every repo whose device was turned off (#14093), reports each as a status change, and keeps
   * the repo held but idle, so its sessions release normally; sync starts again on the first bind after it is turned
   * back on.
   */
  idleTurnedOff(): Promise<void>
  /**
   * Starts a fresh engine for every held repo that runs none and has no retry of its own pending (turned off, signed
   * out, not joined, or idle because another OmO process on this device syncs it), after sync was turned on again on
   * this device; a repo that still cannot sync stays idle. A repo still closing the engine it ran is relaunched once
   * that close is done (within the same bound an acquire waits). Each restarted repo is a status change.
   */
  resumeIdle(): Promise<void>
  status(repo: string): Promise<EngineStatus | SyncUnavailableStatus | SyncConfigInvalidStatus | null>
  /** A sync principal's device name, from the account sessions this runner resolved; undefined when unknown. */
  deviceName(principal: string): string | undefined
}

export function createSyncRunner(options: SyncRunnerOptions): SyncRunner {
  const timers = options.timers ?? PROCESS_TIMERS
  const { logger } = options
  const repos = new Map<string, Held>()
  // Device-name lookups of the sessions resolved so far, by identity (principals are per account).
  const nameLookups = new Map<string, (principal: string) => string | undefined>()
  // A repo whose last session released it, until its engine has closed and dropped the device lease.
  const closing = new Map<string, Promise<void>>()
  // Starts replaced at their deadline outlive the chain that launched them, so they are counted per repo.
  const abandoned = new Map<string, AbandonedStarts>()

  // Closes a running engine and keeps its repo held but idle, so the sessions bound to it release normally and
  // the next bind starts fresh.
  const closeIdle = async (repo: string, held: Held, running: Running): Promise<void> => {
    repos.set(repo, { ...held, ready: Promise.resolve(null), retryPending: () => false })
    running.unwatch()
    await trackClose(repo, running.device.close())
  }

  // A close in flight is recorded until it settles, so a start of the same repo waits for the engine lease it drops.
  // The close itself is returned, so a caller can await it or race it against a deadline (release, #15646).
  const trackClose = (repo: string, done: Promise<void>): Promise<void> => {
    const settled = done.catch(() => undefined)
    closing.set(repo, settled)
    void settled.then(() => {
      if (closing.get(repo) === settled) closing.delete(repo)
    })
    return done
  }

  // A start right after the repo's previous engine began closing would otherwise race its lease and stay idle.
  const awaitPreviousClose = async (pending: Promise<void>, identity: string): Promise<void> => {
    const waitMs = options.closeWaitMs ?? CLOSE_WAIT_MS
    if ((await raceDeadline(pending, waitMs, timers)) === "timeout")
      logger.error(
        `memory sync: the previous engine for this memory did not close within ${waitMs} ms; starting anyway, and this device may stay idle if it still holds its lease`,
        { identity, code: SYNC_CLOSE_WAIT_EXCEEDED },
      )
  }

  // The device's sign-in ended under a running engine: a later sign-in starts fresh on the next bind.
  const endSession = async (identity: string, repo: string): Promise<void> => {
    const held = repos.get(repo)
    if (held === undefined) return
    const running = await held.ready
    if (running === null || !("device" in running) || repos.get(repo) !== held) return
    nameLookups.delete(identity)
    await closeIdle(repo, held, running)
    logger.info(SYNC_IDLE_NO_DEVICE_SESSION, { identity })
  }

  // Memory sync was turned off on this device under a running engine (the desktop's Turn off, or `omo sync
  // disable` in any OmO process here): the engine stops like one whose sign-in ended. Answers whether it stopped
  // one; never rejects.
  const checkTurnedOff = async (repo: string): Promise<boolean> => {
    const held = repos.get(repo)
    if (held === undefined) return false
    try {
      const running = await held.ready
      if (running === null || !("device" in running) || running.turnedOff === undefined) return false
      if (!(await running.turnedOff()) || repos.get(repo) !== held) return false
      await closeIdle(repo, held, running)
      logger.info(SYNC_IDLE_TURNED_OFF, { identity: held.identity })
      return true
    } catch (error) {
      logger.warn("memory sync: a running engine could not be stopped after sync was turned off on this device", {
        identity: held.identity,
        error: String(error),
      })
      return false
    }
  }
  // One check per repo at a time: one failed cycle can report a status change and a refusal together (#14150).
  const turningOff = new Map<string, Promise<boolean>>()
  const idleIfTurnedOff = (repo: string): Promise<boolean> => {
    const pending = turningOff.get(repo)
    if (pending !== undefined) return pending
    const check = checkTurnedOff(repo).finally(() => turningOff.delete(repo))
    turningOff.set(repo, check)
    return check
  }
  // Reports the repo's status after a turned-off check; `onlyIfStopped` reports nothing when the engine kept running.
  const recheckThenReport = (identity: string, repo: string, onlyIfStopped: boolean): void =>
    void idleIfTurnedOff(repo)
      .then((stopped) => {
        if (stopped || !onlyIfStopped) options.onStatusChange?.(repo)
      })
      .catch((error: unknown) =>
        logger.warn("memory sync: the status listener failed", { identity, error: String(error) }),
      )
  const launch = createRepoLauncher({ options, timers, repos, nameLookups, abandoned, endSession, recheckThenReport })

  return {
    async acquire(identity, paths, settings, space) {
      if (!settings.enabled) return
      const pending = closing.get(paths.repo)
      if (pending !== undefined) await awaitPreviousClose(pending, identity)
      const held = repos.get(paths.repo)
      if (held !== undefined) {
        held.users += 1
        return
      }
      const launched = launch(identity, paths, space ?? { profile: null, projectDir: paths.repo }, 1)
      repos.set(paths.repo, launched)
      await launched.ready
    },
    async release(repo, releaseOptions) {
      const held = repos.get(repo)
      if (held === undefined) return
      held.users -= 1
      if (held.users > 0) return
      repos.delete(repo)
      const done = trackClose(
        repo,
        (async () => {
          const running = await held.ready
          if (running === null || !("device" in running)) return
          running.unwatch()
          await running.device.close({ flushLocal: true })
        })(),
      )
      const withinMs = releaseOptions?.flushWithinMs
      if (withinMs === undefined) return done
      if ((await raceDeadline(done, withinMs, timers)) === "timeout")
        logger.warn(
          "memory sync: this session's memory changes were not uploaded before it ended; they upload while OmO keeps running, or the next time it starts on this device",
          { identity: held.identity, code: SYNC_SHUTDOWN_FLUSH_EXCEEDED },
        )
    },
    async idleTurnedOff() {
      await Promise.all(
        [...repos.keys()].map(async (repo) => {
          // A stopped engine is a status change too: the footer and the desktop snapshot drop its last status.
          if (await idleIfTurnedOff(repo)) options.onStatusChange?.(repo)
        }),
      )
    },
    async resumeIdle() {
      await Promise.all(
        [...repos.entries()].map(async ([repo, held]) => {
          if ((await held.ready) !== null || held.retryPending() || repos.get(repo) !== held) return
          const pending = closing.get(repo)
          if (pending !== undefined) await awaitPreviousClose(pending, held.identity)
          if (repos.get(repo) !== held) return
          const resumed = launch(held.identity, held.paths, held.space, held.users)
          repos.set(repo, resumed)
          if ((await resumed.ready) !== null) options.onStatusChange?.(repo)
        }),
      )
    },
    deviceName(principal) {
      for (const lookup of nameLookups.values()) {
        const name = lookup(principal)
        if (name !== undefined) return name
      }
      return undefined
    },
    async status(repo) {
      const running = await repos.get(repo)?.ready
      if (running === undefined || running === null) return null
      return "device" in running ? running.device.status() : running
    },
  }
}
