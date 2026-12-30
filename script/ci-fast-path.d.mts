export type CiMode = {
  readonly generatedReleasePush: boolean
  readonly webOnly: boolean
  readonly runHeavy: boolean
  /** Any non-Linux leg runs: macosMatrix || windowsMatrix. */
  readonly fullMatrix: boolean
  /** The macOS legs run (#16737): every full-matrix push and dispatch, and a pull request whose change can behave differently on macOS. */
  readonly macosMatrix: boolean
  /** The Windows legs run, by the same rule for Windows. */
  readonly windowsMatrix: boolean
  /** The deciding path and rule for each OS, printed in the job summary. */
  readonly osReasons: { readonly macos: string; readonly windows: string }
  /** The Linux test jobs run: false on a plain non-runtime dev push or a light web-only pull request. */
  readonly runTests: boolean
  readonly runtimeTouching: boolean
  /** The root tests that read docs/** or packages/web/** run alone: a web-only pull request (#16739). */
  readonly webDocTests: boolean
}

export function isRuntimePath(path: string): boolean
export function isPlatformSensitivePath(path: string): boolean
export function diffReader(baseSha: string, headSha: string, cwd?: string): (path: string) => string | undefined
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
