import { packageName as protocolPackageName } from "@oh-my-opencode/omo-computer-protocol"

export { type ChildEngine, type LaunchOptions, launchEngine } from "./engine.ts"
export { EngineRefusal, type EngineTransportCode, type EngineTransportError, type StaleRefError } from "./errors.ts"
export {
  ComputerCellStopped,
  createComputerSdk,
  type ActionReply,
  type CellStop,
  type ComputerEngine,
  // The name the tool package still imports for any engine it is given.
  type ComputerEngine as FakeEngine,
  type ReturnedObservation,
} from "./session.ts"
export { type ComputerStep, invalidArguments } from "./steps.ts"

export const packageName = "@oh-my-opencode/omo-computer-sdk" as const

/** The packages this one depends on, exactly the edges of the architecture table. */
export const dependencyPackageNames = [protocolPackageName] as const
