// A caller that found nothing to report asks again from the same old commit at every new head, so git would walk that
// range on every prompt. The answer for the part it already saw cannot change; only the new commits are read.

import { objectRange, readLooseLog } from "./loose-log"
import type { GitLogOptions, MemoryCommit } from "./repo-types"

interface KeptAnswer {
  readonly head: string
  readonly commits: readonly MemoryCommit[]
}

const KEPT_ANSWERS = 16
const kept = new Map<string, KeptAnswer>()

/** `git log` for a bounded query. An unbounded one is not kept: its answer can be the whole history. */
export async function readRangeLog(
  objectsDir: string,
  options: GitLogOptions,
  logWithGit: () => Promise<readonly MemoryCommit[]>,
): Promise<readonly MemoryCommit[]> {
  const loose = await readLooseLog(objectsDir, options)
  if (loose !== undefined) return loose
  const range = objectRange(options.range)
  if (range === undefined || options.limit === undefined || options.since !== undefined) return logWithGit()

  const { grep, includePaths, limit, paths } = options
  const key = JSON.stringify([objectsDir, range.base, limit, paths, grep, includePaths])
  const seen = kept.get(key)
  const added =
    seen === undefined
      ? undefined
      : await readLooseLog(objectsDir, { ...options, range: `${seen.head}..${range.head}` })
  const commits =
    seen === undefined || added === undefined ? await logWithGit() : [...added, ...seen.commits].slice(0, limit)
  kept.delete(key)
  kept.set(key, { head: range.head, commits })
  const oldest = kept.keys().next().value
  if (kept.size > KEPT_ANSWERS && oldest !== undefined) kept.delete(oldest)
  return commits
}
