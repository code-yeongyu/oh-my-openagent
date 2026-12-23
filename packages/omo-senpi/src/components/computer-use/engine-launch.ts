import { EngineTransportError, type LaunchOptions } from "@oh-my-opencode/omo-computer-sdk"
import type { ComputerSettings } from "@oh-my-opencode/senpi-desktop-tool/registration"

class ComputerEngineUnavailable extends Error {
  readonly code = "COMPUTER_ENGINE_UNAVAILABLE"

  constructor() {
    super("No omo-computer-engine is configured. Set computer.engine_path in omo.json.")
    this.name = "ComputerEngineUnavailable"
  }
}

/** The engine the user configured. */
export function configuredEngine({ enginePath }: ComputerSettings): string {
  if (enginePath === undefined) throw new ComputerEngineUnavailable()
  return enginePath
}

/**
 * The desktop engine of the `computer` tool reads the same `computer.engine_path`, so the setting may name that one.
 * It is told by its handshake, before anything else is sent.
 */
export function namingTheSetting(error: unknown, enginePath: string): unknown {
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

/** The safety choices of the user's settings. The stop chord comes from the engine's own consent file. */
export function launchOptions(
  settings: ComputerSettings,
  command: string,
  signal: AbortSignal,
  onDesktopLeft: (message: string) => void,
): LaunchOptions {
  return {
    command,
    session: {
      showCursor: settings.showCursor,
      allowHostRelayOnlyStop: settings.allowHostRelayOnlyStop,
      intervention: settings.intervention,
      macosKeyPriming: settings.macosKeyPriming,
      trace: settings.trace,
    },
    stopPath: {},
    signal,
    onDesktopLeft,
  }
}
