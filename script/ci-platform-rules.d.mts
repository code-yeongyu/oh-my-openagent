export type OsLegs = { macos: boolean; windows: boolean }

/** Committed generated bundles that follow their sources: producer, sources and the every-PR freshness check. */
export declare const GENERATED_BUNDLES: readonly {
  readonly pattern: RegExp
  readonly producer: string
  readonly sources: string
  readonly check: string
}[]

/** The OS legs a changed path selects by its name: the rules that name it, else both unless it is Linux-safe. */
export function platformsOfPath(path: string): OsLegs
export function isPlatformSensitivePath(path: string): boolean
/** The OS legs a changed file's content selects, from its whole text and its changed hunks. */
export function platformsOfContent(
  path: string,
  readChangedFile: (path: string) => string | undefined,
  readChangedDiff: (path: string) => string | undefined,
): OsLegs
/** The OS legs a pull request's changed paths select. */
export function platformsOfChange(
  changedPaths: readonly string[],
  readChangedFile: (path: string) => string | undefined,
  readChangedDiff: (path: string) => string | undefined,
): OsLegs
