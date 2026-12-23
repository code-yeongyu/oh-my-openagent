export const COMPUTER_ENGINE = "omo-computer-engine"
export const COMPUTER_CAPTURE_HELPER = "omo-computer-capture-helper"
export const COMPUTER_PRESENCE_HELPER = "omo-computer-presence-helper"

const MACOS_FILES = [COMPUTER_ENGINE, COMPUTER_CAPTURE_HELPER, COMPUTER_PRESENCE_HELPER] as const

/** The oldest macOS the helpers load on: the capture helper takes its stills with an API of that version. */
export const OLDEST_MACOS = 14

/** The executables of one engine build. The engine starts its helpers from its own directory. */
const FILES = {
  "darwin-arm64": MACOS_FILES,
  "darwin-x64": MACOS_FILES,
  "linux-arm64": [COMPUTER_ENGINE],
  "linux-x64": [COMPUTER_ENGINE],
} as const

export type ComputerEngineHost = keyof typeof FILES
export type ComputerEngineFile = (typeof FILES)[ComputerEngineHost][number]

export function isComputerEngineHost(host: string): host is ComputerEngineHost {
  return Object.hasOwn(FILES, host)
}

export function computerEngineFiles(host: ComputerEngineHost): readonly ComputerEngineFile[] {
  return FILES[host]
}

/** Where a package keeps the engine of `host`, from the package's root, with forward slashes. */
export function computerEnginePayloadDir(host: ComputerEngineHost): string {
  return `native/prebuilds/${host}`
}
