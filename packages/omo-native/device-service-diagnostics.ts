import { existsSync, lstatSync } from "node:fs"
import { join } from "node:path"

import { deviceServiceUnitNames } from "../device-service-core/src/instance-names.ts"
import { deviceServiceHost } from "../device-service-core/src/release/release-assets.ts"
import {
  type PendingDeviceServiceUpdate,
  readPendingDeviceServiceUpdate,
  windowsRelayTaskEnableCommand,
  type WindowsTaskState,
} from "../device-service-core/src/service-diagnostics.ts"
import { deviceServiceStateDir, deviceServiceStateDirIn } from "../device-service-core/src/state-dir.ts"
import { queryWindowsRelayTask } from "../device-service-core/src/windows-task-query.ts"

/** Status must not open the store or depend on a running device service. */
export function deviceServiceDatabaseBytes(env: NodeJS.ProcessEnv): number | undefined {
  const dir = deviceServiceStateDirIn(process.platform, env)
  if (dir === undefined) return undefined
  try {
    const file = lstatSync(join(dir, "service.db"), { throwIfNoEntry: false })
    return file?.isFile() ? file.size : undefined
  } catch (error) {
    if (error instanceof Error && "code" in error) return undefined
    throw error
  }
}

/**
 * The session host unit file of the device service instance `env` names (omo#16914), under `home`; undefined off Linux
 * and macOS. The launchers' pinned cold start (bin/lib/pinned-session-host.js) reads it through this bundle.
 */
export function sessionHostUnitPath(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  home: string,
): string | undefined {
  if (platform !== "linux" && platform !== "darwin") return undefined
  const units = deviceServiceUnitNames(deviceServiceStateDir(platform, env, home), { platform, env, home })
  return platform === "linux"
    ? join(home, ".config", "systemd", "user", units.sessionHostSystemdUnit)
    : join(home, "Library", "LaunchAgents", `${units.sessionHostLaunchdLabel}.plist`)
}

export type DeviceServiceDiagnostics = {
  readonly stateDir: string
  /** The device service instance's task in \\OmO (RelayDaemon for the default instance, omo#16914). */
  readonly task: string
  /** That task's state on Windows when the service is set up here; undefined otherwise (omo#16122). */
  readonly taskState: WindowsTaskState | undefined
  readonly enableCommand: string
  /** A staged release newer than the running one (omo#16139). */
  readonly pendingUpdate: PendingDeviceServiceUpdate | undefined
}

/** What the doctor command reports about the device service, read the way the service itself resolves its state dir. */
export function readDeviceServiceDiagnostics(
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
    readonly arch?: string
    readonly home?: string
    readonly runTaskQuery?: (argv: readonly string[]) => { readonly code: number; readonly stdout: string }
  } = {},
): DeviceServiceDiagnostics {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const stateDir =
    options.home === undefined
      ? deviceServiceStateDir(platform, env)
      : deviceServiceStateDir(platform, env, options.home)
  const setUp = existsSync(stateDir)
  const task = deviceServiceUnitNames(stateDir, {
    platform,
    env,
    ...(options.home === undefined ? {} : { home: options.home }),
  }).windowsRelayTask
  return {
    stateDir,
    task,
    taskState:
      platform === "win32" && setUp
        ? queryWindowsRelayTask({
            task,
            platform,
            ...(options.runTaskQuery === undefined ? {} : { run: options.runTaskQuery }),
          })
        : undefined,
    enableCommand: windowsRelayTaskEnableCommand(task),
    pendingUpdate: setUp
      ? readPendingDeviceServiceUpdate(stateDir, undefined, deviceServiceHost(platform, options.arch ?? process.arch))
      : undefined,
  }
}
