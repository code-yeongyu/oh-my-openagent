import { packageName as protocolPackageName } from "@oh-my-opencode/omo-computer-protocol"

export { ComputerCellStopped, createComputerSdk, type ActionReply, type CellStop, type FakeEngine } from "./session.ts"
export { type ComputerStep, invalidArguments } from "./steps.ts"

export const packageName = "@oh-my-opencode/omo-computer-sdk" as const

/** The packages this one depends on, exactly the edges of the architecture table. */
export const dependencyPackageNames = [protocolPackageName] as const
