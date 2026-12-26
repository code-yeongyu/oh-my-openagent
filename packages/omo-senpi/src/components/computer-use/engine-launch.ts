import { dirname, join } from "node:path"

import {
  COMPUTER_CAPTURE_HELPER,
  COMPUTER_ENGINE,
  COMPUTER_PRESENCE_HELPER,
  computerEngineChecksums,
  type ComputerEngineLocatorOptions,
  isComputerEngineHost,
} from "@oh-my-opencode/omo-computer-engine"
import { EngineTransportError, type EngineVariable, type LaunchOptions } from "@oh-my-opencode/omo-computer-sdk"
import { isSignedRelease } from "@oh-my-opencode/senpi-desktop-engine"
import type { ComputerSettings } from "@oh-my-opencode/senpi-desktop-tool/registration"
import { omoHomeDir, userHomeDir } from "@oh-my-opencode/utils/home-directory"

import { ComputerEngineUnavailable, findEngine } from "./engine-command"
import type { EngineDownloadOptions } from "./engine-download"

const SIGNING_IDENTIFIER = "ai.sisyphuslabs.omo-computer-engine"

/** How the engine is told which helpers are its own. */
const HELPERS = [
  { file: COMPUTER_CAPTURE_HELPER, variable: "OMO_COMPUTER_CAPTURE_HELPER" },
  { file: COMPUTER_PRESENCE_HELPER, variable: "OMO_COMPUTER_PRESENCE_HELPER" },
] as const satisfies readonly { file: string; variable: EngineVariable }[]

/**
 * The engine starts what these variables name, with the permissions the user gave it. So a name from the environment this
 * process was started in, a project's or another engine's, is never passed on.
 */
function namingNoHelper(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const inherited: ReadonlySet<string> = new Set(HELPERS.map(({ variable }) => variable))
  return Object.fromEntries(Object.entries(env).filter(([name]) => !inherited.has(name)))
}

export type EngineStart = Required<Pick<LaunchOptions, "command" | "env">>

export interface EngineLaunchOptions extends ComputerEngineLocatorOptions, EngineDownloadOptions {
  readonly isSigned?: (path: string) => boolean
}

/**
 * The desktop engine of the `computer` tool reads the same `computer.engine_path`, so the setting may name that one.
 * It is told by its handshake, before anything else is sent.
 */
function namingTheSetting(error: unknown, enginePath: string): unknown {
  if (!(error instanceof EngineTransportError) || error.code !== "COMPUTER_ENGINE_INCOMPATIBLE") return error
  return new EngineTransportError(
    error.code,
    `computer.engine_path in omo.json names ${enginePath}, which is no omo-computer-engine of this release. Name one that is.`,
    error.disposition,
    { cause: error },
  )
}

/**
 * The engine drives the desktop its environment names and no other. On a Mac that is the Mac's own, unless the
 * environment already names one. No other system has a desktop to offer by default yet.
 */
export function namingTheDesktop(env: NodeJS.ProcessEnv, platform: string = process.platform): NodeJS.ProcessEnv {
  return platform === "darwin" ? { OMO_COMPUTER_BACKEND: "macos", ...env } : env
}

/**
 * The safety choices of the user's settings, and whether the user lets omo keep telemetry: the engine then writes its
 * own file, and removes it when told no. The stop chord comes from the engine's own consent file.
 */
export function launchOptions(
  settings: ComputerSettings,
  signal: AbortSignal,
  onDesktopLeft: (message: string) => void,
  telemetry: boolean,
): Omit<LaunchOptions, "command"> {
  return {
    session: {
      showCursor: settings.showCursor,
      allowHostRelayOnlyStop: settings.allowHostRelayOnlyStop,
      intervention: settings.intervention,
      macosKeyPriming: settings.macosKeyPriming,
      trace: settings.trace,
      telemetry,
      settings: {
        audit_log: settings.auditLog,
        screenshot_gc: {
          enabled: settings.screenshotGc.enabled,
          stale_ms: settings.screenshotGc.staleMs,
          scan_interval_ms: settings.screenshotGc.scanIntervalMs,
        },
      },
    },
    stopPath: {},
    signal,
    onDesktopLeft,
  }
}

/**
 * Finds the engine and starts it, for a call as for a diagnosis: `options.env` with the desktop it drives is what the
 * engine gets. On a Mac a release always starts from one path, because macOS ties the user's grants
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
  const { platform = process.platform, arch = process.arch } = options
  const env = namingTheDesktop(namingNoHelper(options.env ?? process.env), platform)
  if (enginePath !== undefined) {
    try {
      return await launch({ command: path, env })
    } catch (error) {
      throw namingTheSetting(error, enginePath)
    }
  }
  const isSigned = options.isSigned ?? ((file: string) => isSignedRelease(file, SIGNING_IDENTIFIER))
  const host = `${platform}-${arch}`
  if (release === undefined || platform !== "darwin" || !isComputerEngineHost(host)) {
    return await launch({ command: path, env })
  }
  const from = dirname(path)
  const checksums = files ?? computerEngineChecksums(host, from)
  // A local build must never take the place that holds the user's grants.
  if (!Object.keys(checksums).every((file) => isSigned(join(from, file)))) return await launch({ command: path, env })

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
