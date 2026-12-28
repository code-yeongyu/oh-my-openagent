import { readFileSync, statSync } from "node:fs"
import { dirname, join, posix, win32 } from "node:path"

import { OMO_HOME_ENV, omoHomeDir, userHomeDir } from "@oh-my-opencode/utils/home-directory"

type Env = Readonly<Record<string, string | undefined>>

/** Set by the device service on every process it launches: the absolute state dir it runs with. */
export const DEVICE_SERVICE_STATE_DIR_ENV = "OMO_DEVICE_SERVICE_STATE_DIR"

// Maintained by the device service's install-service beside the default state dir: {"v":1,"state_dir":"<absolute>"}.
const LOCATION_FILE = "device-service.location.json"

// `platform` decides the layout and which strings count as absolute; the dir itself is joined with the host's path
// module, because this host's filesystem opens it (the discovery file is read here, and the endpoint lives under it).
const isAbsoluteOn = (platform: NodeJS.Platform, path: string): boolean =>
  (platform === "win32" ? win32 : posix).isAbsolute(path)

function defaultStateDir(platform: NodeJS.Platform, env: Env, home: string | undefined): string | undefined {
  // An app that bundles omo moves the default with its omo home on every platform (#17049).
  if (nonEmpty(env[OMO_HOME_ENV]?.trim()) !== undefined) return join(omoHomeDir(env), "device-service")
  if (platform !== "win32") return home === undefined ? undefined : join(omoHomeDir(env, home), "device-service")
  // Held to the home's rule: a relative LOCALAPPDATA would resolve against the process's cwd.
  const given = nonEmpty(env.LOCALAPPDATA)
  const localAppData =
    (given !== undefined && isAbsoluteOn(platform, given) ? given : undefined) ??
    (home === undefined ? undefined : join(home, "AppData", "Local"))
  return localAppData === undefined ? undefined : join(localAppData, "OmO", "device-service")
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value

/** The home an environment names: `HOME`, or `USERPROFILE` on Windows (what the OS's own home lookup reads there). */
function envHome(platform: NodeJS.Platform, env: Env): string | undefined {
  const home = nonEmpty(platform === "win32" ? env.USERPROFILE : env.HOME)
  // Held to the state-dir variable's rule: a relative home would resolve against the process's cwd.
  return home !== undefined && isAbsoluteOn(platform, home) ? home : undefined
}

// The contract is a silent fall-through: an unreadable, unparsable or dangling discovery file means the default.
function discoveredStateDir(platform: NodeJS.Platform, defaultDir: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dirname(defaultDir), LOCATION_FILE), "utf8"))
    if (typeof parsed !== "object" || parsed === null || !("v" in parsed) || !("state_dir" in parsed)) return undefined
    const { v, state_dir: stateDir } = parsed
    if (v !== 1 || typeof stateDir !== "string" || !isAbsoluteOn(platform, stateDir)) return undefined
    return statSync(stateDir).isDirectory() ? stateDir : undefined
  } catch {
    return undefined
  }
}

/**
 * Where the service's endpoint and per-boot token live: a non-empty absolute `OMO_DEVICE_SERVICE_STATE_DIR`, else the
 * existing absolute directory named by `device-service.location.json` beside the default dir, else the default
 * `~/.omo/device-service` (POSIX) or `%LOCALAPPDATA%\OmO\device-service` (Windows).
 */
export function deviceServiceStateDir(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  // The environment's home first (#15214's rule), the user's home (#15526's resolver) only when the environment names
  // none: os.homedir() keeps the home it read at process start and ignores a later HOME change, so a process that moved
  // its HOME (a hermetic test, a sandbox) would otherwise still reach the account's real device service.
  home: string = envHome(platform, env) ?? userHomeDir(),
): string {
  // A home is given, so the default always resolves.
  return deviceServiceStateDirIn(platform, env, home) ?? join(omoHomeDir(env, home), "device-service")
}

/**
 * The state dirs of the default device service instance (omo#16914): the built-in default, and the existing dir
 * `device-service.location.json` names when there is one. Either keeps the default instance's unit names.
 */
export function defaultDeviceServiceStateDirs(
  platform: NodeJS.Platform,
  env: Env,
  home: string = envHome(platform, env) ?? userHomeDir(),
): readonly string[] {
  const defaultDir = defaultStateDir(platform, env, home) ?? join(omoHomeDir(env, home), "device-service")
  const discovered = discoveredStateDir(platform, defaultDir)
  return discovered === undefined ? [defaultDir] : [defaultDir, discovered]
}

/**
 * The state dir for a caller that was handed an environment: the same rule, with the home taken from `home` when given,
 * else from the environment itself (`envHome`), never from this process. Undefined when the environment names neither a
 * state dir nor a home: such a caller has no device service to reach, and the process's own home is not its to use.
 */
export function deviceServiceStateDirIn(platform: NodeJS.Platform, env: Env, home?: string): string | undefined {
  const explicit = env[DEVICE_SERVICE_STATE_DIR_ENV]
  if (explicit !== undefined && explicit !== "" && isAbsoluteOn(platform, explicit)) return explicit
  const defaultDir = defaultStateDir(platform, env, home ?? envHome(platform, env))
  if (defaultDir === undefined) return undefined
  return discoveredStateDir(platform, defaultDir) ?? defaultDir
}
