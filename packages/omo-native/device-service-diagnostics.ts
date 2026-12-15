import { existsSync, lstatSync } from "node:fs"
import { join } from "node:path"

import { deviceServiceHost } from "../device-service-core/src/release/release-assets.ts"
import {
  type PendingDeviceServiceUpdate,
  readPendingDeviceServiceUpdate,
  WINDOWS_RELAY_TASK_ENABLE_COMMAND,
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

export type DeviceServiceDiagnostics = {
  readonly stateDir: string
  /** The \\OmO\\RelayDaemon task on Windows when the service is set up here; undefined otherwise (omo#16122). */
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
  return {
    stateDir,
    taskState:
      platform === "win32" && setUp
        ? queryWindowsRelayTask({
            platform,
            ...(options.runTaskQuery === undefined ? {} : { run: options.runTaskQuery }),
          })
        : undefined,
    enableCommand: WINDOWS_RELAY_TASK_ENABLE_COMMAND,
    pendingUpdate: setUp
      ? readPendingDeviceServiceUpdate(stateDir, undefined, deviceServiceHost(platform, options.arch ?? process.arch))
      : undefined,
  }
}
