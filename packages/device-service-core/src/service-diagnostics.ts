import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { compareVersions } from "./release/version.ts"

export type WindowsTaskState = "enabled" | "disabled" | "missing" | "unknown"

export const WINDOWS_RELAY_TASK_ENABLE_COMMAND = 'schtasks /Change /TN "\\OmO\\RelayDaemon" /ENABLE'

export const WINDOWS_RELAY_TASK_DISABLED_NOTICE = `The OmO device service's scheduled task (\\OmO\\RelayDaemon) is disabled. Re-enable it with: ${WINDOWS_RELAY_TASK_ENABLE_COMMAND}`

export type PendingDeviceServiceUpdate = {
  readonly downloadedVersion: string
  readonly runningVersion: string
  readonly status?: string
  readonly reason?: string
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

const readJsonRecord = (path: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const hasServiceBinary = (dir: string): boolean => {
  try {
    return readdirSync(dir).some((entry) => entry.startsWith("omo-device-service"))
  } catch {
    return false
  }
}

/**
 * Detects a downloaded or recorded device-service release newer than the currently running version (omo#16139).
 * Pure filesystem read (no subprocesses, no network).
 */
export function readPendingDeviceServiceUpdate(
  stateDir: string,
  runningVersion?: string,
): PendingDeviceServiceUpdate | undefined {
  const ownerVersion = readJsonRecord(join(stateDir, "owner.info"))?.["version"]
  const running =
    runningVersion !== undefined
      ? runningVersion
      : typeof ownerVersion === "string"
        ? ownerVersion
        : undefined
  if (running === undefined || !SEMVER_RE.test(running)) return undefined

  let best: string | undefined
  const binDir = join(stateDir, "bin")
  if (existsSync(binDir)) {
    try {
      for (const entry of readdirSync(binDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !SEMVER_RE.test(entry.name)) continue
        if (compareVersions(entry.name, running) <= 0) continue
        if (!hasServiceBinary(join(binDir, entry.name))) continue
        if (best === undefined || compareVersions(entry.name, best) > 0) best = entry.name
      }
    } catch {
      /* ignore unreadable bin dir */
    }
  }

  const update = readJsonRecord(join(stateDir, "update", "update.json"))
  const target = update?.["target_version"]
  let status: string | undefined
  let reason: string | undefined
  if (typeof target === "string" && SEMVER_RE.test(target) && compareVersions(target, running) > 0) {
    if (best === undefined || compareVersions(target, best) >= 0) {
      best = target
      if (typeof update?.["status"] === "string" && update["status"] !== "") status = update["status"]
      if (typeof update?.["reason"] === "string" && update["reason"] !== "") reason = update["reason"]
    }
  }

  if (best === undefined) return undefined
  return {
    downloadedVersion: best,
    runningVersion: running,
    ...(status === undefined ? {} : { status }),
    ...(reason === undefined ? {} : { reason }),
  }
}
