import { existsSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

import {
  type ColdWakeHost,
  type ColdWakeOutcome,
  ColdWakeUnitError,
  deviceServiceStateDir,
  deviceServiceUnitNames,
  installColdWake,
  installedSessionHostRuntimeVersions,
  LEGACY_PRIMARY_HOST_LABEL,
  type LegacyAgentOutcome,
  readColdWake,
  refreshColdWake,
  retireLegacyPrimaryHost,
  runCommand,
  SERVICE_API_URL_ENV,
  SessionHostLaunch,
  uninstallColdWake,
  type UnitState,
} from "../device-service-core/src/index.ts"
import { omoHomeDir } from "../utils/src/home-directory"

// omo#13594: the cold-wake unit of this device. `omo remote bootstrap` and `enable` install it, `disable` removes it, and a
// bootstrap on a device whose remote sessions are off removes it too, so it never comes back while they stay off.

export type ColdWake = {
  readonly install: () => Promise<ColdWakeOutcome>
  readonly uninstall: () => Promise<ColdWakeOutcome>
  /** What this device's service manager reports about both units; undefined where there is no session host unit. */
  readonly status: () => Promise<LocalStatus | undefined>
  /** Unloads and removes the legacy `ai.omo.primary-host` KeepAlive agent an older omo installed (macOS, omo#13114). */
  readonly retireLegacyAgent: () => Promise<LegacyAgentOutcome>
}

/** The `local` part of `omo remote status --json`. */
export type LocalStatus = {
  readonly session_host: {
    readonly unit: string
    readonly state: UnitState
    readonly enabled: boolean
    readonly pinned: boolean | "unknown"
  }
  readonly device_service: { readonly unit: string; readonly state: UnitState }
  readonly cold_wake_entry: boolean | "unknown"
  readonly agent_dir: string
}

const UNSUPPORTED: ColdWakeOutcome = { kind: "unsupported" }

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds))

type Env = Readonly<Record<string, string | undefined>>

type ColdWakeOptions = {
  readonly binaryPath: string
  readonly agentDir: string
  readonly platform?: NodeJS.Platform
  readonly env?: Env
  readonly home?: string
}

/**
 * This user's service manager, for the units of the device service instance `env` names (its state dir, omo#16914):
 * the default instance's fixed names, or another instance's own. Undefined off Linux and macOS.
 */
function coldWakeHost(platform: NodeJS.Platform, env: Env, home?: string): ColdWakeHost | undefined {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined
  if ((platform !== "linux" && platform !== "darwin") || uid === undefined) return undefined
  const units = deviceServiceUnitNames(instanceStateDir(platform, env, home), {
    platform,
    env,
    ...(home === undefined ? {} : { home }),
  })
  return { platform, home: home ?? homedir(), uid, run: runCommand, pause, units }
}

// The state dir every `omo remote` path talks to (remote-entry's deviceServiceStateDir()), unless a test names a home.
const instanceStateDir = (platform: NodeJS.Platform, env: Env, home: string | undefined): string =>
  home === undefined ? deviceServiceStateDir(platform, env) : deviceServiceStateDir(platform, env, home)

/** The omo home `env` names, when it is not the default one. */
const ownOmoHome = (env: Env, home: string = homedir()): string | undefined =>
  omoHomeDir(env, home) === omoHomeDir({}, home) ? undefined : omoHomeDir(env, home)

/** The launch's own omo home, unless its agent dir lies elsewhere: a unit for the default agent dir must never name it. */
function servedOmoHome(launch: { readonly agentDir: string; readonly env?: Env; readonly home?: string }) {
  const omoHome = ownOmoHome(launch.env ?? process.env, launch.home)
  if (omoHome === undefined) return undefined
  const real = (path: string): string => (existsSync(path) ? realpathSync(path) : resolve(path))
  return real(join(omoHome, "agent")) === real(launch.agentDir) ? omoHome : undefined
}

/** This device's service manager and the session host start for `binaryPath`; undefined off Linux and macOS. */
function deviceColdWake(options: ColdWakeOptions) {
  const env = options.env ?? process.env
  const host = coldWakeHost(options.platform ?? process.platform, env, options.home)
  if (host === undefined) return undefined
  // A non-default instance's session host names its state dir and account service, so the host it starts registers
  // with that instance; the default's unit keeps today's text.
  const instance =
    host.units.instanceId === undefined
      ? {}
      : {
          stateDir: instanceStateDir(host.platform, env, options.home),
          serviceApiUrl: env[SERVICE_API_URL_ENV],
        }
  const launchOf = (): SessionHostLaunch | ColdWakeOutcome => {
    try {
      return SessionHostLaunch.from({
        omoBin: options.binaryPath,
        execPath: process.execPath,
        agentDir: options.agentDir,
        path: env.PATH,
        preferredRuntime: env.SENPI_RUNTIME,
        ...instance,
        omoHome: ownOmoHome(env, options.home),
      })
    } catch (error) {
      if (error instanceof ColdWakeUnitError) return { kind: "failed", step: "unit", detail: error.message }
      throw error
    }
  }
  return { host, launchOf }
}

/** This device's cold wake: the unit runs `binaryPath daemon run` for `agentDir`. Linux and macOS only. */
export function coldWakeSetup(options: ColdWakeOptions): ColdWake {
  const device = deviceColdWake(options)
  if (device === undefined)
    return {
      install: async () => UNSUPPORTED,
      uninstall: async () => UNSUPPORTED,
      status: async () => undefined,
      retireLegacyAgent: async () => ({ kind: "unsupported" }),
    }
  const { host, launchOf } = device
  const withLaunch = async (apply: (launch: SessionHostLaunch) => Promise<ColdWakeOutcome>) => {
    const launch = launchOf()
    return launch instanceof SessionHostLaunch ? apply(launch) : launch
  }
  return {
    retireLegacyAgent: () => retireLegacyPrimaryHost(host),
    install: () => withLaunch((launch) => installColdWake(host, launch)),
    uninstall: () => withLaunch((launch) => uninstallColdWake(host, launch)),
    status: async () => {
      const launch = launchOf()
      if (!(launch instanceof SessionHostLaunch)) return undefined
      const read = await readColdWake(host, launch)
      return {
        session_host: { ...read.sessionHost, pinned: read.pinnedHost },
        device_service: read.deviceService,
        cold_wake_entry: read.coldWakeEntry,
        agent_dir: options.agentDir,
      }
    },
  }
}

/** One line for stderr when the cold wake could not be set up or removed; nothing when it was, or never applies here. */
function coldWakeNotice(outcome: ColdWakeOutcome): string | undefined {
  switch (outcome.kind) {
    case "installed":
    case "removed":
    case "unsupported":
      return undefined
    case "service_not_installed":
      return "Cold wake is not set up: the OmO device service is not installed as a user service on this device."
    case "table_invalid":
      return `Cold wake is not set up: the device service's OMO_RELAYD_SERVICES table cannot be read (${outcome.reason}). Fix or remove it, then run omo remote bootstrap.`
    case "service_replaced":
      return "Cold wake is not in the state omo set: OmO Desktop reinstalled the device service while omo restarted it, and the reinstalled service's OMO_RELAYD_SERVICES table does not carry omo's change to the cold-wake entry. omo's own session host part is done. Quit or update OmO Desktop so it stops reinstalling the device service, then run omo remote bootstrap again."
    case "failed":
      return `Cold wake could not be set up (${outcome.step}: ${outcome.detail}). Messages to this device's sessions need a running omo until it is.`
  }
}

/**
 * omo#14191: a launch of `runtime` (release `version`) brings an installed session host unit an older runtime wrote to
 * this runtime's program and shape; `omo update` cannot, because the new runtime copy only exists once the new launcher
 * has run. Every other launch costs one file read. A failure is one line on `error` and never blocks the launch.
 * `agentDir` is the launch's own: only the unit that serves it is ever refreshed (omo#15029).
 */
export async function refreshColdWakeAtLaunch(
  options: {
    readonly runtime: string
    readonly isOlder: (installedRuntimeVersion: string) => boolean
    readonly agentDir: string
    readonly platform?: NodeJS.Platform
    readonly home?: string
    readonly env?: Env
  },
  error: (line: string) => void,
): Promise<void> {
  const host = coldWakeHost(options.platform ?? process.platform, options.env ?? process.env, options.home)
  if (host === undefined) return
  try {
    const outcome = await refreshColdWake(host, {
      runtime: options.runtime,
      isOlder: options.isOlder,
      agentDir: options.agentDir,
      omoHome: servedOmoHome(options),
    })
    const notice = outcome === undefined ? undefined : coldWakeNotice(outcome)
    if (notice !== undefined) error(notice)
  } catch (cause) {
    error(`Cold wake could not be refreshed (${cause instanceof Error ? cause.message : String(cause)}).`)
  }
}

/**
 * The runtime versions this device's installed session host units name, of every device service instance and whatever
 * agent dir each serves (omo#16914); empty off Linux and macOS or with no unit. A launch's runtime prune keeps them
 * (#15264 review M1). A unit that exists but cannot be read throws, so the caller skips the prune rather than delete a
 * runtime the unit may name.
 */
export function sessionHostRuntimeVersions(
  options: { readonly platform?: NodeJS.Platform; readonly home?: string } = {},
): readonly string[] {
  const host = coldWakeHost(options.platform ?? process.platform, process.env, options.home)
  return host === undefined ? [] : installedSessionHostRuntimeVersions(host)
}

/**
 * Retires the legacy `ai.omo.primary-host` agent (omo#13114); a failure is one line on `error` and never stops the
 * bootstrap that runs it.
 */
export async function retireLegacyAgent(coldWake: ColdWake, error: (line: string) => void): Promise<void> {
  try {
    const outcome = await coldWake.retireLegacyAgent()
    if (outcome.kind === "failed")
      error(
        `The legacy ${LEGACY_PRIMARY_HOST_LABEL} agent could not be removed (${outcome.step}: ${outcome.detail}). Remove it with launchctl bootout, then delete its plist in ~/Library/LaunchAgents.`,
      )
  } catch (cause) {
    error(
      `The legacy ${LEGACY_PRIMARY_HOST_LABEL} agent could not be removed (${cause instanceof Error ? cause.message : String(cause)}).`,
    )
  }
}

export async function applyColdWake(
  coldWake: ColdWake,
  enabled: boolean,
  error: (line: string) => void,
): Promise<ColdWakeOutcome> {
  const outcome = await (enabled ? coldWake.install() : coldWake.uninstall())
  // Removing finds nothing to remove when the device service is not installed: that is not worth a notice.
  const notice = !enabled && outcome.kind === "service_not_installed" ? undefined : coldWakeNotice(outcome)
  if (notice !== undefined) error(notice)
  return outcome
}
