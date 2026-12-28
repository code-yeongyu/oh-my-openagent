import type { PathLike } from "node:fs"

import { fsErrorCode, retryOnEintr } from "./retry"

// Windows refuses a rename onto a file another handle holds open (a reader, the search indexer,
// an antivirus scan) with EPERM, EBUSY or EACCES, and the hold usually clears within milliseconds.
// Atomic memory writes rename a temporary file over their target, so a passing hold would lose the
// write. POSIX reports EPERM/EACCES only for real permission errors, so it fails at once there.
// Windows also answers EPERM/EACCES when a directory is renamed onto one that already exists, which
// POSIX reports as ENOTEMPTY/EEXIST. For a publish-once rename (many candidates, one winner) that is a
// lost race, not a hold: `published` tells the two apart so a loser fails at once instead of waiting
// out the whole retry budget (#16540).
const CONTENTION_CODES = new Set(["EPERM", "EBUSY", "EACCES"])
const CONTENTION_DELAYS_MS: readonly number[] = [10, 25, 50, 100, 200, 400]

export type RenameContentionDeps = {
  readonly rename: (from: PathLike, to: PathLike) => Promise<void>
  readonly platform: NodeJS.Platform
  readonly delaysMs?: readonly number[]
  readonly sleep?: (ms: number) => Promise<void>
  readonly admit?: (begin: () => Promise<void>) => Promise<void>
  /** True once the target holds another writer's published copy, so no retry can land this rename. */
  readonly published?: () => Promise<boolean>
}

const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export async function renameWithContentionRetry(
  from: PathLike,
  to: PathLike,
  deps: RenameContentionDeps,
): Promise<void> {
  const delays = deps.platform === "win32" ? (deps.delaysMs ?? CONTENTION_DELAYS_MS) : []
  const sleep = deps.sleep ?? sleepFor
  for (let attempt = 0; ; attempt += 1) {
    try {
      await retryOnEintr(() =>
        deps.admit === undefined ? deps.rename(from, to) : deps.admit(() => deps.rename(from, to)),
      )
      return
    } catch (error) {
      const delay = delays[attempt]
      const code = fsErrorCode(error)
      if (delay === undefined || code === undefined || !CONTENTION_CODES.has(code)) throw error
      if (deps.published !== undefined && (await deps.published())) throw error
      await sleep(delay)
    }
  }
}
