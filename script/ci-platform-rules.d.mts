export type OsLegs = {
  macos: boolean
  windows: boolean
  /** The first deciding path and rule per OS; an absent key means no changed path needs that OS. */
  reasons: { macos?: string; windows?: string }
}

/** The OS legs a pull request's changed paths select. */
export function platformsOfChange(
  changedPaths: readonly string[],
  readChangedFile: (path: string) => string | undefined,
  readChangedDiff: (path: string) => string | undefined,
  collect?: (os: "macos" | "windows", path: string | null) => void,
): OsLegs
export function isPlatformSensitivePath(path: string): boolean
