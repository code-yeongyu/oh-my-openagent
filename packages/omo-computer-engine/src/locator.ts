import { existsSync } from "node:fs"
import { release as kernelRelease } from "node:os"
import { dirname, join } from "node:path"

import { type InstallationRefusal, refuseInstallation } from "./installation.ts"
import { COMPUTER_ENGINE, computerEnginePayloadDir, isComputerEngineHost, OLDEST_MACOS } from "./layout.ts"

export interface SystemRefusal {
  readonly code: "macos-too-old"
  readonly neededMacos: number
  readonly message: string
}

export type ComputerEngineRefusal =
  | InstallationRefusal
  | SystemRefusal
  | { readonly code: "unsupported-host"; readonly host: string; readonly message: string }

export type ComputerEngineLocation = { readonly path: string } | { readonly refusal: ComputerEngineRefusal }

interface SystemOptions {
  readonly platform?: string
  /** The kernel's version, as `os.release()` gives it. */
  readonly release?: string
}

export interface ComputerEngineLocatorOptions extends SystemOptions {
  readonly arch?: string
  /** Package roots, in the order they are asked. */
  readonly packageDirs?: readonly string[]
}

/** Asked before an engine starts, because its helpers would fail only later. */
export function refuseSystem({ platform = process.platform, release = kernelRelease() }: SystemOptions = {}):
  SystemRefusal | undefined {
  // Darwin 23 is macOS 14. The kernel's number has only grown since, also when macOS went from 15 to 26.
  if (platform !== "darwin" || Number.parseInt(release, 10) >= OLDEST_MACOS + 9) return undefined
  const message = `Computer use needs macOS ${OLDEST_MACOS} or later. This Mac runs an older version.`
  return { code: "macos-too-old", neededMacos: OLDEST_MACOS, message }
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
  release,
  packageDirs = installedPackageDirs(),
}: ComputerEngineLocatorOptions = {}): ComputerEngineLocation {
  const host = `${platform}-${arch}`
  if (!isComputerEngineHost(host)) {
    return { refusal: { code: "unsupported-host", host, message: `There is no ${COMPUTER_ENGINE} for ${host}.` } }
  }
  const tooOld = refuseSystem({ platform, release })
  if (tooOld !== undefined) return { refusal: tooOld }
  const dirs = packageDirs.map((packageDir) => join(packageDir, computerEnginePayloadDir(host)))
  const dir = dirs.find((candidate) => existsSync(join(candidate, COMPUTER_ENGINE)))
  if (dir === undefined) {
    const message = `${COMPUTER_ENGINE} is missing from the installed package. Looked in ${dirs.join(", ")}.`
    return { refusal: { code: "missing", file: COMPUTER_ENGINE, dir: dirs[0] ?? "", message } }
  }
  const refusal = refuseInstallation(dir, host)
  return refusal === undefined ? { path: join(dir, COMPUTER_ENGINE) } : { refusal }
}
