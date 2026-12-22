import { existsSync } from "node:fs"
import { dirname, join } from "node:path"

import { type InstallationRefusal, refuseInstallation } from "./installation.ts"
import { COMPUTER_ENGINE, computerEnginePayloadDir, isComputerEngineHost } from "./layout.ts"

export type ComputerEngineRefusal =
  InstallationRefusal | { readonly code: "unsupported-host"; readonly host: string; readonly message: string }

export type ComputerEngineLocation = { readonly path: string } | { readonly refusal: ComputerEngineRefusal }

export interface ComputerEngineLocatorOptions {
  readonly platform?: string
  readonly arch?: string
  /** Package roots, in the order they are asked. */
  readonly packageDirs?: readonly string[]
}

/** The extracted payload the launcher names, then the directory of the running executable. */
function installedPackageDirs(): readonly string[] {
  const execDir = dirname(process.execPath)
  const { OMO_PACKAGE_DIR: payload } = process.env
  return payload ? [payload, execDir] : [execDir]
}

/**
 * The engine of the installed package. The first package that holds one decides: when a helper beside it is missing or
 * was built for another system, that is the answer, and no other copy hides it.
 */
export function locateComputerEngine({
  platform = process.platform,
  arch = process.arch,
  packageDirs = installedPackageDirs(),
}: ComputerEngineLocatorOptions = {}): ComputerEngineLocation {
  const host = `${platform}-${arch}`
  if (!isComputerEngineHost(host)) {
    return { refusal: { code: "unsupported-host", host, message: `There is no ${COMPUTER_ENGINE} for ${host}.` } }
  }
  const dirs = packageDirs.map((packageDir) => join(packageDir, computerEnginePayloadDir(host)))
  const dir = dirs.find((candidate) => existsSync(join(candidate, COMPUTER_ENGINE)))
  if (dir === undefined) {
    const message = `${COMPUTER_ENGINE} is missing from the installed package. Looked in ${dirs.join(", ")}.`
    return { refusal: { code: "missing", file: COMPUTER_ENGINE, dir: dirs[0] ?? "", message } }
  }
  const refusal = refuseInstallation(dir, host)
  return refusal === undefined ? { path: join(dir, COMPUTER_ENGINE) } : { refusal }
}
