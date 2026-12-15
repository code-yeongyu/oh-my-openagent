import { homedir } from "node:os"

import {
  type ColdWakeOutcome,
  ColdWakeUnitError,
  installColdWake,
  installedSessionHostRuntimeVersion,
  LEGACY_PRIMARY_HOST_LABEL,
  type LegacyAgentOutcome,
  readColdWake,
  refreshColdWake,
  retireLegacyPrimaryHost,
  runCommand,
  SessionHostLaunch,
  uninstallColdWake,
  type UnitState,
} from "../device-service-core/src/index.ts"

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

type ColdWakeOptions = {
  readonly binaryPath: string
  readonly agentDir: string
  readonly platform?: NodeJS.Platform
  readonly env?: Readonly<Record<string, string | undefined>>
}

/** This user's service manager; undefined off Linux and macOS. */
function coldWakeHost(platform: NodeJS.Platform, home = homedir()) {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined
  if ((platform !== "linux" && platform !== "darwin") || uid === undefined) return undefined
  return { platform, home, uid, run: runCommand, pause }
}

/** This device's service manager and the session host start for `binaryPath`; undefined off Linux and macOS. */
function deviceColdWake(options: ColdWakeOptions) {
  const host = coldWakeHost(options.platform ?? process.platform)
  if (host === undefined) return undefined
  const launchOf = (): SessionHostLaunch | ColdWakeOutcome => {
    try {
      const env = options.env ?? process.env
      return SessionHostLaunch.from({
        omoBin: options.binaryPath,
        execPath: process.execPath,
        agentDir: options.agentDir,
        path: env.PATH,
        preferredRuntime: env.SENPI_RUNTIME,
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
  },
  error: (line: string) => void,
): Promise<void> {
  const host = coldWakeHost(options.platform ?? process.platform, options.home)
  if (host === undefined) return
  try {
    const outcome = await refreshColdWake(host, {
      runtime: options.runtime,
      isOlder: options.isOlder,
      agentDir: options.agentDir,
    })
    const notice = outcome === undefined ? undefined : coldWakeNotice(outcome)
    if (notice !== undefined) error(notice)
  } catch (cause) {
    error(`Cold wake could not be refreshed (${cause instanceof Error ? cause.message : String(cause)}).`)
  }
}

/**
 * The runtime version this device's installed session host unit names, whatever agent dir it serves; undefined off
 * Linux and macOS or with no unit. A launch's runtime prune keeps it (#15264 review M1). A unit that exists but cannot
 * be read throws, so the caller skips the prune rather than delete a runtime the unit may name.
 */
export function sessionHostRuntimeVersion(
  options: { readonly platform?: NodeJS.Platform; readonly home?: string } = {},
): string | undefined {
  const host = coldWakeHost(options.platform ?? process.platform, options.home)
  return host === undefined ? undefined : installedSessionHostRuntimeVersion(host)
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
