import {
  COMPUTER_ENGINE,
  type ComputerEngineLocatorOptions,
  isComputerEngineHost,
  locateComputerEngine,
  refuseSystem,
} from "@oh-my-opencode/omo-computer-engine"
import { cancelled, NOT_SENT } from "@oh-my-opencode/omo-computer-sdk"

import {
  ComputerEngineNotInstalled,
  downloadedEngine,
  type EngineDownloadOptions,
  type FoundEngine,
} from "./engine-download"
import { omoReleaseVersion } from "./engine-source"

export class ComputerEngineUnavailable extends Error {
  readonly code = "COMPUTER_ENGINE_UNAVAILABLE"

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "ComputerEngineUnavailable"
  }
}

/**
 * The engine to start: the one the user named in `computer.engine_path`, else the installed package's, else, for an npm
 * install, the one of its release. What could only fail later is refused here by name: a macOS too old for the helpers,
 * or a package that lacks one of them. Such a package is broken, and no download hides that.
 */
export async function findEngine(
  enginePath: string | undefined,
  options: ComputerEngineLocatorOptions & EngineDownloadOptions = {},
): Promise<FoundEngine> {
  const tooOld = refuseSystem(options)
  if (tooOld !== undefined) throw new ComputerEngineUnavailable(tooOld.message)
  if (enginePath !== undefined) return { path: enginePath }
  const located = locateComputerEngine(options)
  if ("path" in located) return { path: located.path, release: omoReleaseVersion(options.env ?? process.env) }
  const { refusal } = located
  const { platform = process.platform, arch = process.arch, signal } = options
  const host = `${platform}-${arch}`
  if (refusal.code === "missing" && refusal.file === COMPUTER_ENGINE && isComputerEngineHost(host)) {
    const downloaded = await downloadedEngine(host, options).catch((error: unknown) => {
      if (signal?.aborted) throw cancelled(signal, NOT_SENT)
      if (error instanceof ComputerEngineNotInstalled) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ComputerEngineUnavailable(`${COMPUTER_ENGINE} could not be installed. ${message}`, { cause: error })
    })
    if (downloaded !== undefined) return downloaded
  }
  throw new ComputerEngineUnavailable(refusal.message)
}
