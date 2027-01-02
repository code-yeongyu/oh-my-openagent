import { AGREEMENTS_PATH } from "../agreements/types"
import type { GitMemoryRepo, GitPathState } from "../git"
import { parsePorcelainPath } from "../git"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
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
 * A stored recovery planned on an older HEAD that has written nothing yet: every path still holds its pre-state.
 * Its plan is stale (routing and content were read at the old HEAD) but discarding it loses no write, so the caller
 * re-plans instead of failing closed for good (#15417). A path at its post-state or anywhere else keeps the recovery.
 * With `afterOtherCommits`, a path that another commit has changed since and that is clean counts as well: a batch
 * without a queue has no other way to be planned again. If commits since then have held every line of the plan, the
 * write has landed, even if somebody removed a note later.
 */
export async function isUnappliedStaleFactsRecovery(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
  afterOtherCommits = false,
): Promise<boolean> {
  if (recovery.paths.some((entry) => entry.path === AGREEMENTS_PATH)) return false
  if ((await repo.head()) === recovery.headBeforeApply) return false
  // A leftover of another write that a process may still own can go by itself: then this plan waits for it, too.
  const status = afterOtherCommits
    ? await repo.statusAfterSwapRecovery().catch((error: unknown) => {
        if (StrandedWorktreeSwapError.is(error) && !error.waiting) return undefined
        throw error
      })
    : undefined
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
  if (status === undefined) return false
  const dirty = new Set(status.split(/\r?\n/).filter(Boolean).map(parsePorcelainPath))
  if (dirty.has(null) || moved.some((entry) => dirty.has(entry.path))) return false
  return !(await planHasLanded(repo, recovery))
}

async function planHasLanded(repo: GitMemoryRepo, recovery: FactsApplyRecovery): Promise<boolean> {
  for (const { path, pre, post } of recovery.paths) {
    const planned = await repo.git.result(["cat-file", "blob", post.index.oid])
    const old = pre.index === null ? undefined : await repo.git.result(["cat-file", "blob", pre.index.oid])
    // Git prunes old objects and rewritten commits. Without them nobody can tell, and a note twice is better than none.
    if (planned.code !== 0 || (old !== undefined && old.code !== 0)) return false
    const before = new Set(old?.stdout.split("\n"))
    const missing = new Set(planned.stdout.split("\n").filter((line) => !before.has(line)))
    const since = await repo.git.result([
      ...STABLE_LOG_OUTPUT,
      "log",
      "--format=%H",
      `${recovery.headBeforeApply}..HEAD`,
      "--",
      path,
    ])
    if (since.code !== 0) return false
    for (const sha of since.stdout.split("\n").filter(Boolean)) {
      const held = await repo.git.result(["show", `${sha}:${path}`])
      if (held.code === 0) for (const line of held.stdout.split("\n")) missing.delete(line)
    }
    if (missing.size > 0) return false
  }
  return true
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
