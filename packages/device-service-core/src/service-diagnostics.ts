import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { type DeviceServiceHost, deviceServiceAssetName, deviceServiceHost } from "./release/release-assets.ts"
import { compareVersions, isSemver } from "./release/version.ts"

export type WindowsTaskState = "enabled" | "disabled" | "missing" | "unknown"

/** The command that re-enables a device service instance's disabled task (`task` from deviceServiceUnitNames). */
export const windowsRelayTaskEnableCommand = (task: string): string => `schtasks /Change /TN "\\OmO\\${task}" /ENABLE`

export type PendingDeviceServiceUpdate = {
  readonly downloadedVersion: string
  readonly runningVersion: string
  readonly status?: string
  readonly reason?: string
}

const readJsonRecord = (path: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const isRegularFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// Where a complete release of this host's asset sits: `bin/<version>` (acquire.ts, the installer's pinned acquire) and
// `update/release/<version>` (the running service's own updater, relayd update-fetch.ts, before install-service swaps it in).
const STAGED_RELEASE_ROOTS: readonly (readonly string[])[] = [["bin"], ["update", "release"]]

const versionDirs = (dir: string): readonly string[] => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/**
 * The newest device-service release staged in `<stateDir>/bin/<version>` or `<stateDir>/update/release/<version>` that is newer than the running version, read
 * from the layout acquire.ts writes (a complete release dir renamed into place, holding this host's exact asset), and the
 * `update/update.json` record when it names that same release (omo#16139). Pure filesystem read.
 */
export function readPendingDeviceServiceUpdate(
  stateDir: string,
  runningVersion: string | undefined,
  host: DeviceServiceHost | undefined = deviceServiceHost(process.platform, process.arch),
): PendingDeviceServiceUpdate | undefined {
  if (host === undefined) return undefined
  const ownerVersion = readJsonRecord(join(stateDir, "owner.info"))?.["version"]
  const running = runningVersion ?? (typeof ownerVersion === "string" ? ownerVersion : undefined)
  if (running === undefined || !isSemver(running)) return undefined

  const asset = deviceServiceAssetName(host)
  let staged: string | undefined
  for (const root of STAGED_RELEASE_ROOTS) {
    for (const version of versionDirs(join(stateDir, ...root))) {
      if (!isSemver(version) || compareVersions(version, running) <= 0) continue
      if (!isRegularFile(join(stateDir, ...root, version, asset))) continue
      if (staged === undefined || compareVersions(version, staged) > 0) staged = version
    }
  }
  if (staged === undefined) return undefined

  const update = readJsonRecord(join(stateDir, "update", "update.json"))
  const record = update?.["target_version"] === staged ? update : undefined
  const status = record?.["status"]
  const reason = record?.["reason"]
  return {
    downloadedVersion: staged,
    runningVersion: running,
    ...(typeof status === "string" && status !== "" ? { status } : {}),
    ...(typeof reason === "string" && reason !== "" ? { reason } : {}),
  }
}
