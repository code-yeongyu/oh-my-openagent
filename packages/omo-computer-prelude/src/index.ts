export { ComputerCellStopped, ComputerError, createComputerPrelude } from "./functions.ts"
export { KERNEL_SOURCE } from "./generated/kernel-source.ts"

export const packageName = "@oh-my-opencode/omo-computer-prelude" as const

/** The packages this one depends on, exactly the edges of the architecture table. */
export const dependencyPackageNames = [] as const
