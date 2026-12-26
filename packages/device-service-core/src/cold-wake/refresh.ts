import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { OMO_HOME_ENV } from "@oh-my-opencode/utils/home-directory"

import { isSessionHostUnitFile } from "../instance-names.ts"
import { DEVICE_SERVICE_STATE_DIR_ENV } from "../state-dir.ts"
import { bootstrapJob, plistPath } from "./darwin.ts"
import { type ColdWakeHost, type ColdWakeOutcome, failed, writeIfChanged } from "./host.ts"
import { readInstalledSessionHostUnit } from "./installed-unit.ts"
import { unitDir } from "./linux.ts"
import {
  ColdWakeUnitError,
  launchdSessionHostPlist,
  SERVICE_API_URL_ENV,
  SessionHostLaunch,
  systemdSessionHostUnit,
} from "./session-host-unit.ts"

// An installed unit's omo-managed runtime: the compiled `~/.omo/binary-runtime/<version>/omo`, or the version-directory
// layout's `~/.omo/omo-versions/<version>/...` launcher script its unit names behind the runtime that runs it (omo#14258).
// Either separator: the runtime path is joined with this host's path module.
const INSTALLED_RUNTIME = /[\\/](?:binary-runtime|omo-versions)[\\/]([^\\/]+)[\\/]/

const installedRuntimeVersion = (argv: readonly string[]): string | undefined => {
  for (const arg of argv) {
    const version = INSTALLED_RUNTIME.exec(arg)?.[1]
    if (version !== undefined) return version
  }
  return undefined
}

const INSTALLED: ColdWakeOutcome = { kind: "installed", serviceRestarted: false }

const unitFilesDir = (host: ColdWakeHost): string =>
  host.platform === "darwin" ? join(host.home, "Library", "LaunchAgents") : unitDir(host.home)

export const sessionHostUnitPath = (host: ColdWakeHost): string =>
  host.platform === "darwin"
    ? plistPath(host.home, host.units.sessionHostLaunchdLabel)
    : join(unitDir(host.home), host.units.sessionHostSystemdUnit)

/**
 * The omo-managed runtime versions the installed session host units of every device service instance name (omo#16914),
 * whatever agent dir each serves; empty when no unit is installed or none names one. A runtime prune keeps them (#15264
 * review M1): a unit serving another agent dir or instance is never refreshed by this launch, so deleting its runtime
 * would leave it naming a missing binary.
 */
export function installedSessionHostRuntimeVersions(host: ColdWakeHost): readonly string[] {
  const dir = unitFilesDir(host)
  if (!existsSync(dir)) return []
  const versions = new Set<string>()
  for (const name of readdirSync(dir)) {
    if (!isSessionHostUnitFile(host.platform, name)) continue
    const installed = readInstalledSessionHostUnit(readFileSync(join(dir, name), "utf8"), host.platform === "darwin")
    const version = installed === undefined ? undefined : installedRuntimeVersion(installed.argv)
    if (version !== undefined) versions.add(version)
  }
  return [...versions]
}

/**
 * omo#14191: a launch of a newer runtime brings an installed session host unit's program and shape forward - an older
 * omo's KeepAlive / Restart=always unit naming an older `binary-runtime/<version>/omo` - and nothing else. The agent dir
 * and PATH stay the installed unit's, so the launching process's environment never reaches the unit (#14194 review
 * H1/M1), but for the omo home that agent dir lies in, which older units do not name (#12978).
 * Undefined, after one file read and no service manager call, when there is nothing to do: no unit (a refresh never
 * installs one), a unit no omo-managed runtime owns (binary-runtime or omo-versions, omo#14258), one `isOlder` does
 * not call older than this runtime, or one that serves another agent dir than the launch's own (omo#15029): a launch
 * with an isolated agent dir, such as a test or QA run of a local build, must never point the device-wide unit at its
 * runtime or restart the shared host.
 */
export async function refreshColdWake(
  host: ColdWakeHost,
  options: {
    readonly runtime: string
    readonly isOlder: (installedRuntimeVersion: string) => boolean
    readonly agentDir: string
    /** The launch's omo home when it is not the default one: a unit written before #12978 does not name it. */
    readonly omoHome?: string | undefined
  },
): Promise<ColdWakeOutcome | undefined> {
  const darwin = host.platform === "darwin"
  const path = sessionHostUnitPath(host)
  if (!existsSync(path)) return undefined
  const installed = readInstalledSessionHostUnit(readFileSync(path, "utf8"), darwin)
  const version = installed === undefined ? undefined : installedRuntimeVersion(installed.argv)
  if (installed === undefined || version === undefined || !options.isOlder(version)) return undefined
  const agentDir = installed.env.get("OMO_CODING_AGENT_DIR")
  if (agentDir === undefined || resolve(agentDir) !== resolve(options.agentDir)) return undefined
  let launch: SessionHostLaunch
  try {
    launch = SessionHostLaunch.from({
      omoBin: options.runtime,
      execPath: options.runtime,
      agentDir,
      path: installed.env.get("PATH"),
      stateDir: installed.env.get(DEVICE_SERVICE_STATE_DIR_ENV),
      serviceApiUrl: installed.env.get(SERVICE_API_URL_ENV),
      omoHome: installed.env.get(OMO_HOME_ENV) ?? options.omoHome,
    })
  } catch (error) {
    if (error instanceof ColdWakeUnitError) return failed("unit", error.message)
    throw error
  }
  const text = darwin
    ? launchdSessionHostPlist(launch, host.units.sessionHostLaunchdLabel)
    : systemdSessionHostUnit(launch)
  if (!writeIfChanged(path, text)) return undefined
  return darwin ? reloadDarwin(host, path) : reloadLinux(host)
}

// Loaded again only when enabled, and queued (`--no-block`): the launch never waits on the oneshot ensure, and a unit the
// user disabled stays disabled (#14194 review L2).
async function reloadLinux(host: ColdWakeHost): Promise<ColdWakeOutcome> {
  const systemctl = (...args: string[]) => host.run(["systemctl", "--user", ...args])
  const reloaded = await systemctl("daemon-reload")
  if (reloaded.exitCode !== 0) return failed("daemon_reload", reloaded.output)
  const unit = host.units.sessionHostSystemdUnit
  const shown = await systemctl("show", unit, "-p", "UnitFileState")
  if (shown.exitCode !== 0) return failed("unit_show", shown.output)
  if (!/^UnitFileState=enabled$/m.test(shown.output)) return INSTALLED
  const restarted = await systemctl("--no-block", "restart", unit)
  return restarted.exitCode === 0 ? INSTALLED : failed("unit_restart", restarted.output)
}

// A job the user disabled keeps its new plist on disk and is neither loaded nor enabled.
async function reloadDarwin(host: ColdWakeHost, plist: string): Promise<ColdWakeOutcome> {
  const domain = `gui/${host.uid}`
  const label = host.units.sessionHostLaunchdLabel
  const disabled = await host.run(["launchctl", "print-disabled", domain])
  if (new RegExp(`"${label.replaceAll(".", "\\.")}" => (disabled|true)`).test(disabled.output)) return INSTALLED
  await host.run(["launchctl", "bootout", `${domain}/${label}`])
  const loaded = await bootstrapJob(host, plist)
  return loaded.exitCode === 0 ? INSTALLED : failed("unit_load", loaded.output)
}
