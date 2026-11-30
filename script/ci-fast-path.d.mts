export type CiMode = {
  readonly generatedReleasePush: boolean
  readonly releaseStateOnGreenBase: boolean
  readonly webOnly: boolean
  readonly runHeavy: boolean
  readonly linuxLegs: boolean
  readonly linuxHeavy: boolean
  readonly fullMatrix: boolean
  readonly runtimeTouching: boolean
  readonly labelRefused: boolean
  readonly labelHonoredOverFileCap: boolean
}

export function isRuntimePath(path: string): boolean
export function classifyCiMode(input: {
  readonly eventName: string
  readonly headCommitMessage: string
  readonly changedPaths: readonly string[]
  readonly diffAvailable: boolean
  readonly mergeParentCount: number
  readonly headRef?: string
  readonly labels?: readonly string[]
  readonly body?: string
  readonly changedFiles?: number
  readonly basePlatformGreen?: boolean
  readonly ref?: string
  readonly platforms?: "all" | "non-linux"
}): CiMode
