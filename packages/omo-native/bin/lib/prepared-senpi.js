import { join } from "node:path"
import { ensureEnginePrepared, preparePluginLaunchSpec } from "./engine-prepare.js"
import { packageManifest, packageRoot, resolveSenpi, updateTarget } from "./package-paths.js"

export function preparedSenpi() {
  preparePluginLaunchSpec({ pluginRoot: join(packageRoot, "plugin") })
  const senpi = resolveSenpi()
  ensureEnginePrepared({
    senpiRoot: senpi.packageRoot,
    omoVersion: packageManifest().version,
    reinstallCommand: updateTarget().command,
  })
  return senpi
}
