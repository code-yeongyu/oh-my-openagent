import { dirname, join } from "node:path"

import {
  COMPUTER_CAPTURE_HELPER,
  COMPUTER_ENGINE,
  COMPUTER_PRESENCE_HELPER,
  computerEngineChecksums,
  type ComputerEngineLocatorOptions,
  isComputerEngineHost,
} from "@oh-my-opencode/omo-computer-engine"
import type { LaunchOptions } from "@oh-my-opencode/omo-computer-sdk"
import { isSignedRelease } from "@oh-my-opencode/senpi-desktop-engine"
import { omoHomeDir, userHomeDir } from "@oh-my-opencode/utils/home-directory"

import { ComputerEngineUnavailable, findEngine } from "./engine-command"
import type { EngineDownloadOptions } from "./engine-download"

const SIGNING_IDENTIFIER = "ai.sisyphuslabs.omo-computer-engine"

/** How the engine is told which helpers are its own. */
const HELPERS = [
  { file: COMPUTER_CAPTURE_HELPER, variable: "OMO_COMPUTER_CAPTURE_HELPER" },
  { file: COMPUTER_PRESENCE_HELPER, variable: "OMO_COMPUTER_PRESENCE_HELPER" },
] as const

export type EngineStart = Pick<LaunchOptions, "command" | "env">

export interface EngineLaunchOptions extends ComputerEngineLocatorOptions, EngineDownloadOptions {
  readonly isSigned?: (path: string) => boolean
}

/**
 * Finds the engine and starts it. On a Mac a release always starts from one path, because macOS ties the user's grants
 * to where an executable lies. `launch` has to spawn before it returns: until then no other process can replace a file.
 *
 * An update replaces the engine under its name, which a running engine survives. That one still starts its helpers by
 * path, now or later, so theirs carry their checksum and it is told both: it never gets those of another build.
 */
export async function startEngine<T>(
  enginePath: string | undefined,
  options: EngineLaunchOptions,
  launch: (engine: EngineStart) => T,
): Promise<Awaited<T>> {
  const { path, release, files } = await findEngine(enginePath, options)
  const { platform = process.platform, arch = process.arch, env = process.env } = options
  const isSigned = options.isSigned ?? ((file: string) => isSignedRelease(file, SIGNING_IDENTIFIER))
  const host = `${platform}-${arch}`
  if (release === undefined || platform !== "darwin" || !isComputerEngineHost(host)) {
    return await launch({ command: path })
  }
  const from = dirname(path)
  const checksums = files ?? computerEngineChecksums(host, from)
  // A local build must never take the place that holds the user's grants.
  if (!Object.keys(checksums).every((file) => isSigned(join(from, file)))) return await launch({ command: path })

  const directory = join(omoHomeDir(env, env.HOME ?? userHomeDir()), "engines", COMPUTER_ENGINE, host)
  const helpers = HELPERS.map(({ file, variable }) => {
    const sha256 = checksums[file] ?? ""
    return { path: join(from, file), sha256, name: `${file}-${sha256.slice(0, 16)}`, variable }
  })
  const variables = Object.fromEntries(helpers.map(({ variable, name }) => [variable, join(directory, name)]))
  const { launchStableEngine } = await import("@oh-my-opencode/senpi-desktop-engine/stable-launch")
  const source = { path, sha256: checksums[COMPUTER_ENGINE] ?? "", version: release, directory }
  const start = (command: string) => launch({ command, env: { ...env, ...variables } })
  let started: T
  try {
    started = launchStableEngine({ ...source, name: COMPUTER_ENGINE, beside: helpers }, start, isSigned).value
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ComputerEngineUnavailable(`${COMPUTER_ENGINE} could not be put into ${directory}. ${message}`, {
      cause: error,
    })
  }
  return await started
}
