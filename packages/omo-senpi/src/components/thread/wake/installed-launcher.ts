import { accessSync, constants } from "node:fs"
import { isAbsolute } from "node:path"

import { resolveSenpiLaunch } from "../../memory/worker/senpi-command"
import { INSTALLED_LAUNCHER_ENV } from "./installed-launcher-env"

type EngineLauncher = ReturnType<typeof resolveSenpiLaunch>

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * omo#15673: the shared operator host must run the INSTALLED version. A session keeps the binary-runtime it started on
 * across `omo update`, so its own engine would restart the host from that older runtime; the installed launcher hands
 * off to the installed runtime instead. Without one (an npm install, a runtime run directly, a launcher since removed)
 * the running engine ensures, as before.
 */
export function resolveHostEnsureLaunch(env: NodeJS.ProcessEnv): EngineLauncher {
  const installed = env[INSTALLED_LAUNCHER_ENV]
  if (installed !== undefined && isAbsolute(installed) && executable(installed))
    return { command: installed, prefixArgs: [] }
  return resolveSenpiLaunch(env)
}
