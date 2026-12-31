import { type ENV_SEAMS, packageName as protocolPackageName } from "@oh-my-opencode/omo-computer-protocol"

export type { AppState } from "./apps.ts"
export { type ActionReply, type CellStop, ComputerCellStopped, InputLatch } from "./cell-stop.ts"
export type { ConsentFault, DeafReason, HostFault } from "@oh-my-opencode/omo-computer-protocol"
export type { EngineFacts, PermissionFact } from "./diagnosis.ts"
export { type ChildEngine, diagnoseEngine, type LaunchOptions, launchEngine, liftStopBeforeSession } from "./engine.ts"
export {
  cancelled,
  EngineRefusal,
  type EngineTransportCode,
  EngineTransportError,
  NOT_SENT,
  type StaleRefError,
} from "./errors.ts"
export type { Picture } from "./picture.ts"
export {
  type Accept,
  createComputerSdk,
  type ComputerEngine,
  // The name the tool package still imports for any engine it is given.
  type ComputerEngine as FakeEngine,
  type ReturnedObservation,
} from "./session.ts"
export type { StopLift } from "./stop-path.ts"
export { type ComputerStep, type EngineStep, invalidArguments } from "./steps.ts"

/** A variable the engine reads. It refuses to start with any other `OMO_COMPUTER_*` in its environment. */
export type EngineVariable = (typeof ENV_SEAMS)[number]

export const packageName = "@oh-my-opencode/omo-computer-sdk" as const

/** The packages this one depends on, exactly the edges of the architecture table. */
export const dependencyPackageNames = [protocolPackageName] as const
