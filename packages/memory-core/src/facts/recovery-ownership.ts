import { AGREEMENTS_PATH } from "../agreements/types"
import type { GitMemoryRepo, GitPathState } from "../git"
import { parsePorcelainPath } from "../git"
import { StrandedWorktreeSwapError } from "../git/worktree-swap-debris"
import type { FactsApplyRecovery } from "./mutation-plan"

export type FactsOwnedState = ReadonlyMap<string, GitPathState>

export async function captureOwnedFactsState(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
): Promise<FactsOwnedState | undefined> {
  if ((await repo.head()) !== recovery.headBeforeApply) return undefined
  const allowed = new Set(recovery.paths.map((entry) => entry.path))
  const dirty = (await repo.statusAfterSwapRecovery()).split(/\r?\n/).filter(Boolean)
  if (
    dirty.some((line) => {
      const path = parsePorcelainPath(line)
      return path === null || !allowed.has(path)
    })
  )
    return undefined
  const current = await repo.pathState.captureAll([...allowed])
  return recovery.paths.every((entry) => {
    const state = current.get(entry.path)
    return (
      state !== undefined &&
      ownedIdentity(state.index, entry.pre.index, entry.post.index) &&
      ownedIdentity(state.worktree, entry.pre.worktree, entry.post.worktree)
    )
  })
    ? current
    : undefined
}

/**
 * A stored recovery planned on an older HEAD that has nothing unfinished in the files: every path still holds its
 * pre-state, or another commit has changed it since and it is clean. Its plan is stale (routing and content were read
 * at the old HEAD) but discarding it loses no write, so the caller re-plans instead of failing closed for good
 * (#15417). A path at its post-state, or one with uncommitted content, keeps the recovery.
 */
export async function isUnappliedStaleFactsRecovery(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
): Promise<boolean> {
  if (recovery.paths.some((entry) => entry.path === AGREEMENTS_PATH)) return false
  if ((await repo.head()) === recovery.headBeforeApply) return false
  const current = await repo.pathState.captureAll(recovery.paths.map((entry) => entry.path))
  const moved = recovery.paths.filter((entry) => {
    const state = current.get(entry.path)
    return !(
      state !== undefined &&
      sameIdentity(state.index, entry.pre.index) &&
      sameIdentity(state.worktree, entry.pre.worktree)
    )
  })
  if (moved.length === 0) return true
  if (moved.some((entry) => sameIdentity(current.get(entry.path)?.index, entry.post.index))) return false
  const status = await repo.statusAfterSwapRecovery().catch((error: unknown) => {
    if (StrandedWorktreeSwapError.is(error)) return undefined
    throw error
  })
  if (status === undefined) return false
  const dirty = new Set(status.split(/\r?\n/).filter(Boolean).map(parsePorcelainPath))
  return !dirty.has(null) && moved.every((entry) => !dirty.has(entry.path))
}

export function sameFactsOwnedState(left: FactsOwnedState, right: FactsOwnedState): boolean {
  if (left.size !== right.size) return false
  return [...left].every(([path, state]) => sameIdentity(state, right.get(path)))
}

export function sameIdentity(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function ownedIdentity<T>(actual: T, pre: T, post: T): boolean {
  return sameIdentity(actual, pre) || sameIdentity(actual, post)
}
