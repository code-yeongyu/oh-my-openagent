import { packageName as protocolPackageName } from "@oh-my-opencode/omo-computer-protocol"

/** Locator, checksum and signature trust, stable-path launch and bunshin descriptor of the omo-computer-engine binary. */
export const packageName = "@oh-my-opencode/omo-computer-engine" as const

/** The packages this one depends on, exactly the edges of the architecture table. */
export const dependencyPackageNames = [protocolPackageName] as const

export { type InstallationRefusal, refuseInstallation } from "./installation.ts"
export {
  COMPUTER_CAPTURE_HELPER,
  COMPUTER_ENGINE,
  COMPUTER_PRESENCE_HELPER,
  type ComputerEngineFile,
  type ComputerEngineHost,
  computerEngineFiles,
  computerEnginePayloadDir,
  isComputerEngineHost,
} from "./layout.ts"
export {
  COMPUTER_ENGINE_PINS,
  type ComputerEnginePin,
  type ComputerEnginePins,
  computerEngineArchive,
  computerEngineChecksums,
  holdsPinnedEngine,
  parseComputerEnginePins,
  unpackComputerEngine,
} from "./release-archive.ts"
export {
  type ComputerEngineLocation,
  type ComputerEngineLocatorOptions,
  type ComputerEngineRefusal,
  locateComputerEngine,
  refuseSystem,
  type SystemRefusal,
} from "./locator.ts"
