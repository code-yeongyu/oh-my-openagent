export type CiMode = {
  readonly generatedReleasePush: boolean
  readonly webOnly: boolean
  readonly runHeavy: boolean
  readonly fullMatrix: boolean
  /** The Linux test jobs run: false on a light dev push (#16412) and a web-only pull request. */
  readonly runTests: boolean
  readonly runtimeTouching: boolean
  /** The root tests that read docs/** or packages/web/** run alone: a web-only pull request (#16739). */
  readonly webDocTests: boolean
}

export function isRuntimePath(path: string): boolean
export function isPlatformSensitivePath(path: string): boolean
export function classifyCiMode(input: {
  readonly eventName: string
  readonly ref?: string
  readonly platformRun?: boolean
  readonly headCommitMessage: string
  readonly changedPaths: readonly string[]
  readonly diffAvailable: boolean
  readonly mergeParentCount: number
  readonly readChangedFile?: (path: string) => string | undefined
  /** The unified diff of one changed file; the platform probe reads its hunks instead of the whole file. */
  readonly readChangedDiff?: (path: string) => string | undefined
}): CiMode
