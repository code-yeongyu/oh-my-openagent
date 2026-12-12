import { packageName as protocolPackageName } from "@oh-my-opencode/omo-computer-protocol"

/** Typed facade, transports, step interpreter and error mapper of computer-use v3. */
export const packageName = "@oh-my-opencode/omo-computer-sdk" as const

/** The packages this one depends on, exactly the edges of the architecture table. */
export const dependencyPackageNames = [protocolPackageName] as const

export { ComputerRefusal, ComputerStepError, type RefusalReason } from "./errors.ts"
export {
  type HelperStep,
  type InterpreterOptions,
  runChain,
  runSequence,
  type SequenceFailure,
  type SequenceOutcome,
  type WaitStep,
} from "./interpreter.ts"
export {
  type CallLimits,
  type CallOptions,
  ComputerSession,
  type HelperResult,
  type OpenSessionOptions,
  openSession,
} from "./session.ts"
export { type LineTransport, spawnEngine } from "./transport.ts"
