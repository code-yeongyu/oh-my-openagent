import { ledgerPaths } from "../agreements/types"
import type { GitMemoryRepo, GitPathState, MemoryCommit } from "../git"
import type { AgreementRecoveryInput } from "./agreement-recovery"
import { planFactsMutation, type FactsApplyRecovery } from "./mutation-plan"
import { mergeNote } from "./recovery-lines"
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
  prior?: MemoryCommit,
) {
  const notes = recovery.paths.filter((entry) => !ledgerPaths.includes(entry.path))
  if (prior && recovery.notesDeferred) {
    const before = await repo.lsTreeBlobs(prior.sha + "^")
    const after = await repo.lsTreeBlobs(prior.sha)
    for (const path of prior.paths ?? []) {
      if (ledgerPaths.includes(path)) continue
      const oid = after.find((entry) => entry.path === path)?.oid
      const old = before.find((entry) => entry.path === path)?.oid
      const file = (oid: string) => ({
        index: { oid, mode: "100644" as const },
        worktree: { kind: "file" as const, oid, mode: 0o600 },
      })
      if (oid)
        notes.push({ path, pre: old ? file(old) : { index: null, worktree: { kind: "missing" } }, post: file(oid) })
    }
  }
  if (!notes.length && !recovery.notesDeferred) return []
  if (!(await restoreNotes(repo, recovery, parent))) return
  if (notes.length && prior) {
    const states = await repo.pathState.captureAll(notes.map((entry) => entry.path))
    if (
      notes.every((entry) => {
        const state = states.get(entry.path)
        return (
          state?.index?.oid === entry.post.index.oid &&
          state.worktree.kind === "file" &&
          state.worktree.oid === entry.post.worktree.oid
        )
      })
    )
      return notes.map((entry) => ({ ...entry, pre: states.get(entry.path) ?? entry.pre }))
  }
  if (!recovery.notesDeferred && parent === recovery.headBeforeApply) {
    const states = await repo.pathState.captureAll(notes.map((entry) => entry.path))
    if (notes.every((entry) => sameIdentity(states.get(entry.path), entry.pre))) return notes
  }
  if (notes.length && notes.every((entry) => entry.path.startsWith("notes/facts/"))) {
    const merged = []
    for (const entry of notes) {
      if ((await repo.status([entry.path])).trim()) return
      const now = await repo.pathState.capture(entry.path)
      if (now.index && now.worktree.kind === "file") {
        merged.push(await mergeNote(repo, entry, now))
      }
    }
    if (merged.length === notes.length) return merged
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
    if (next.headBeforeApply !== parent) return
    return Promise.all(
      next.paths.map((entry) => {
        const month = (path: string) => path.replace(/(\d{4}-\d{2})-\d+\.md$/, "$1.md")
        const original = notes.find((saved) => month(saved.path) === month(entry.path))
        if (!original || !entry.path.startsWith("notes/facts/")) return entry
        if (original.path === entry.path) return mergeNote(repo, original, entry.pre)
        if (!entry.pre.index) return entry
        return mergeNote(repo, { ...original, path: entry.path }, entry.pre, true)
      }),
    )
  } catch (error) {
    if (!(error instanceof Error && error.name === "FactsPlanParentDirtyError")) throw error
  }
}
