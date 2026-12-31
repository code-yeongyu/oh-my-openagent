import { ledgerPaths } from "../agreements/types"
import type { GitMemoryRepo, GitPathState } from "../git"
import type { AgreementRecoveryInput } from "./agreement-recovery"
import { planFactsMutation, type FactsApplyRecovery } from "./mutation-plan"
import { sameIdentity } from "./recovery-ownership"

// Recover an interrupted setter only when its exact bytes are still there.
// A concurrent commit can have replaced either surface independently.
async function restoreNotes(repo: GitMemoryRepo, recovery: FactsApplyRecovery, parent: string) {
  const tree = await repo.lsTreeBlobs(parent)
  const dirty = (await repo.status()).split(/\r?\n/).filter(Boolean)
  for (const { path, pre, post } of recovery.paths) {
    if (ledgerPaths.includes(path) || !dirty.some((line) => line.slice(3) === path)) continue
    const state = await repo.pathState.capture(path)
    const oid = tree.find((entry) => entry.path === path)?.oid
    const base: GitPathState = {
      index: oid ? { mode: post.index.mode, oid } : null,
      worktree: oid ? { kind: "file", mode: post.worktree.mode, oid } : { kind: "missing" },
    }
    if ((await repo.head()) !== parent) return false
    if (![base, pre, post].some((image) => sameIdentity(state.index, image.index))) return false
    if (![base, pre, post].some((image) => sameIdentity(state.worktree, image.worktree))) return false
    if (!sameIdentity(state.index, base.index)) {
      if (!(await repo.pathState.writeIndexIfIdentity(path, state.index, base.index))) return false
    }
    if (!sameIdentity(state.worktree, base.worktree)) {
      if (!(await repo.pathState.writeWorktreeIfIdentity(path, state.worktree, base.worktree))) return false
    }
  }
  return true
}

export async function recoverNotes(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
  parent: string,
  input?: AgreementRecoveryInput,
) {
  const notes = recovery.paths.filter((entry) => !ledgerPaths.includes(entry.path))
  if (!notes.length && !recovery.notesDeferred) return []
  if (!(await restoreNotes(repo, recovery, parent))) return
  if (!recovery.notesDeferred && parent === recovery.headBeforeApply) {
    const states = await repo.pathState.captureAll(notes.map((entry) => entry.path))
    if (notes.every((entry) => sameIdentity(states.get(entry.path), entry.pre))) return notes
  }
  const records = input?.batch.records ?? recovery.noteRecords
  if (!records?.length) return
  try {
    const next = await planFactsMutation(
      repo,
      { batchId: recovery.batchId, records },
      recovery.people ?? undefined,
      undefined,
      undefined,
      undefined,
      1,
      true,
    )
    if (next.headBeforeApply === parent) return next.paths
  } catch (error) {
    if (!(error instanceof Error && error.name === "FactsPlanParentDirtyError")) throw error
  }
}
