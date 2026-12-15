import { createHash } from "node:crypto"
import { posix, resolve, win32 } from "node:path"

import { DEVICE_SERVICE_STATE_DIR_ENV, defaultDeviceServiceStateDirs } from "./state-dir.ts"

// omo#16914: a device service instance is identified by its state dir, and every unit, plist, drop-in and scheduled task
// of it is named here, from that dir alone. The default state dir (the built-in one, or the one device-service.location.json
// names) keeps the names every existing install has. Any other absolute dir gets the suffix <id>: the first 12 lowercase
// hex characters of sha256 over the UTF-8 bytes of the dir, normalized by the platform's path.resolve (separators and
// dot segments collapsed, no trailing separator; no case folding and no symlink resolution). The device service and the
// desktop app derive the same names by the same rule, so two instances never write each other's units.

type Env = Readonly<Record<string, string | undefined>>

const ID_LENGTH = 12

export type DeviceServiceUnitNames = {
  /** The instance suffix; undefined for the default instance, whose names carry none. */
  readonly instanceId: string | undefined
  readonly relaydLaunchdLabel: string
  readonly relaydSystemdUnit: string
  readonly sessionHostLaunchdLabel: string
  readonly sessionHostSystemdUnit: string
  /** The device service's task in the Task Scheduler folder `\OmO`. */
  readonly windowsRelayTask: string
}

const normalized = (platform: NodeJS.Platform, stateDir: string): string =>
  (platform === "win32" ? win32 : posix).resolve(stateDir)

/** The instance suffix of `stateDir`: the first 12 hex characters of sha256 over its normalized absolute path. */
export const deviceServiceInstanceId = (stateDir: string, platform: NodeJS.Platform = process.platform): string =>
  createHash("sha256").update(normalized(platform, stateDir), "utf8").digest("hex").slice(0, ID_LENGTH)

const namesFor = (id: string | undefined): DeviceServiceUnitNames => ({
  instanceId: id,
  relaydLaunchdLabel: id === undefined ? "ai.omo.relay-daemon" : `ai.omo.relay-daemon.${id}`,
  relaydSystemdUnit: id === undefined ? "omo-relay-daemon.service" : `omo-relay-daemon-${id}.service`,
  sessionHostLaunchdLabel: id === undefined ? "ai.omo.session-host" : `ai.omo.session-host.${id}`,
  sessionHostSystemdUnit: id === undefined ? "omo-session-host.service" : `omo-session-host-${id}.service`,
  windowsRelayTask: id === undefined ? "RelayDaemon" : `RelayDaemon-${id}`,
})

/**
 * Every service manager name of the device service instance at `stateDir` (absolute). `env` and `home` locate the
 * default state dir as the device service does (the instance's own OMO_DEVICE_SERVICE_STATE_DIR is ignored for that).
 */
export function deviceServiceUnitNames(
  stateDir: string,
  options: { readonly platform?: NodeJS.Platform; readonly env?: Env; readonly home?: string } = {},
): DeviceServiceUnitNames {
  const platform = options.platform ?? process.platform
  const env = { ...(options.env ?? process.env), [DEVICE_SERVICE_STATE_DIR_ENV]: undefined }
  // The default dirs are joined with this host's path module (state-dir.ts: this host's filesystem opens them), so a
  // match under this host's rules counts as well as one under the platform's; only the instance id hashes the platform's
  // own spelling.
  const isDefault = defaultDeviceServiceStateDirs(platform, env, options.home).some(
    (candidate) =>
      resolve(candidate) === resolve(stateDir) || normalized(platform, candidate) === normalized(platform, stateDir),
  )
  return namesFor(isDefault ? undefined : deviceServiceInstanceId(stateDir, platform))
}

const SESSION_HOST_UNIT_FILE = {
  linux: /^omo-session-host(?:-[0-9a-f]{12})?\.service$/,
  darwin: /^ai\.omo\.session-host(?:\.[0-9a-f]{12})?\.plist$/,
} as const

/** Whether `fileName` is a session host unit file of any instance: what a runtime prune must keep runtimes for. */
export const isSessionHostUnitFile = (platform: "linux" | "darwin", fileName: string): boolean =>
  SESSION_HOST_UNIT_FILE[platform].test(fileName)
