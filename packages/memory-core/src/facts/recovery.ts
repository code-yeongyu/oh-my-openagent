import { ledgerPaths } from "../agreements/types"
import { finishPublication, publishVerified } from "../agreements/publish-verified"
import { recoverNotes } from "./recovery-notes"
import { parseLog, line, AGREEMENTS_LOG_PATH } from "../agreements/ops"
import { project } from "../agreements/project"
import { StrandedWorktreeSwapError, type GitCommitAuthor, type GitMemoryRepo, type MemoryCommit } from "../git"
import { PROVENANCE_STRIPPED_TRAILER, strippedLegacyUserHeader } from "../tools/claim-frontmatter"
import type { FactsApplyRecovery } from "./mutation-plan"
import { FactsMutationTransaction } from "./recovery-mutation"
import { captureOwnedFactsState, sameFactsOwnedState } from "./recovery-ownership"
import { unionAgreementRecovery, type AgreementRecoveryInput } from "./agreement-recovery"

export type FactsRecoveryResult =
  | { readonly outcome: "committed"; readonly sha: string; readonly affectedPaths: readonly string[] }
  | { readonly outcome: "parent_dirty"; readonly detail?: string }

export async function findFactsBatchReceipt(repo: GitMemoryRepo, batchId: string): Promise<MemoryCommit | undefined> {
  return (await repo.log()).find((commit) => commit.trailers["Omo-Facts-Batch"] === batchId)
}

export async function applyFactsRecovery(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
  recordCount: number,
  author: GitCommitAuthor,
  agreementInput?: AgreementRecoveryInput,
): Promise<FactsRecoveryResult> {
  if (recovery.paths.some((entry) => ledgerPaths.includes(entry.path))) {
    try {
      return await recoverLedgerBatch(repo, recovery, recordCount, author, agreementInput)
    } catch (error) {
      if (error instanceof Error && error.name !== "MemorySecretError") Object.assign(error, { waiting: true })
      throw error
    }
  }
  let observed
  try {
    observed = await captureOwnedFactsState(repo, recovery)
  } catch (error) {
    if (StrandedWorktreeSwapError.is(error) && !error.waiting) return { outcome: "parent_dirty", detail: error.message }
    throw error
  }
  if (observed === undefined) return { outcome: "parent_dirty" }
  const boundary = await captureOwnedFactsState(repo, recovery)
  if (boundary === undefined) return { outcome: "parent_dirty" }
  if (!sameFactsOwnedState(observed, boundary)) return { outcome: "parent_dirty" }
  const transaction = new FactsMutationTransaction(repo, recovery, boundary)
  try {
    await transaction.restorePreState()
    await transaction.applyPostState()
    const message = commitMessage(recovery.batchId, recordCount, await strippedHeaderPaths(repo, recovery), [])
    const result = await repo.commitPrepared(
      recovery.paths.map((entry) => entry.path),
      message,
      author,
    )
    return { outcome: "committed", sha: result.sha, affectedPaths: recovery.paths.map((entry) => entry.path) }
  } catch (error) {
    await transaction.rollback()
    if (error instanceof Error && error.name === "FactsOwnershipLostError") {
      const recoveryPath = "recoveryPath" in error ? error.recoveryPath : undefined
      return {
        outcome: "parent_dirty",
        ...(recoveryPath === undefined ? {} : { detail: `Foreign entry retained at ${recoveryPath}` }),
      }
    }
    throw error
  }
}

async function recoverLedgerBatch(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
  count: number,
  author: GitCommitAuthor,
  input?: AgreementRecoveryInput,
): Promise<FactsRecoveryResult> {
  await repo.prepareWrite()
  for (let attempt = 0; attempt < 3; attempt++) {
    await finishPublication(repo)
    await repo.statusAfterSwapRecovery()
    const parent = await repo.head()
    if (!parent) throw new Error("Missing facts HEAD")
    const history = await repo.log({ grep: [recovery.batchId], includePaths: true })
    const prior = history.find((commit) => commit.trailers["Omo-Facts-Batch"] === recovery.batchId)
    const committed = prior ?? history.find((commit) => commit.trailers["Omo-Agreements-Batch"] === recovery.batchId)
    const { paths: agreements, revised } = await unionAgreementRecovery(repo, recovery, parent, committed, input)
    const notes = await recoverNotes(repo, recovery, parent, input, prior)
    const paths = [...agreements, ...(notes ?? [])]
    const affectedPaths = paths.map((entry) => entry.path)
    const waiting = notes === undefined
    const tree = await repo.lsTreeBlobs(parent)
    const unchanged = paths.every(
      (entry) =>
        tree.find((item) => item.path === entry.path)?.oid === entry.post.index.oid &&
        entry.pre.index?.oid === entry.post.index.oid &&
        entry.pre.worktree.kind === "file" &&
        entry.pre.worktree.oid === entry.post.worktree.oid,
    )
    let sha = parent
    if (!unchanged || (!prior && !waiting)) {
      if (revised || (notes && recovery.notesDeferred)) {
        const saved = [...agreements, ...(notes ?? recovery.paths.filter((entry) => !ledgerPaths.includes(entry.path)))]
        recovery = {
          ...recovery,
          paths: saved.sort((a, b) => (a.path < b.path ? -1 : 1)),
          notesDeferred: waiting && !!recovery.notesDeferred,
        }
        await input?.publishRecovery?.(recovery)
      }
      const merged = { ...recovery, paths }
      const message = commitMessage(
        waiting || prior ? undefined : recovery.batchId,
        count,
        await strippedHeaderPaths(repo, merged),
        await evictedAgreementIds(repo, merged, recovery),
      )
      const trailer = waiting && !committed ? "\nOmo-Agreements-Batch: " + recovery.batchId : ""
      const published = await publishVerified(repo, parent, paths, message + trailer, author)
      if (!published) continue
      sha = published
    }
    if (waiting) throw new Error("Waiting for uncommitted changes in the facts notes. Agreements are saved.")
    return { outcome: "committed", sha, affectedPaths }
  }
  throw new Error("Agreement files moved during facts recovery")
}

// The facts lane removes an agreement only by evicting it at the cap; each removal is named in the commit.
async function evictedAgreementIds(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
  original: FactsApplyRecovery,
): Promise<readonly string[]> {
  const plan = original.paths.find((entry) => entry.path === AGREEMENTS_LOG_PATH)
  const merged = recovery.paths.find((entry) => entry.path === AGREEMENTS_LOG_PATH)
  if (plan && merged) {
    const prior = plan.pre.worktree
    const previous = new Set(prior.kind === "file" ? (await repo.pathState.readBlob(prior.oid)).split("\n") : [])
    const planned = new Set((await repo.pathState.readBlob(plan.post.worktree.oid)).split("\n"))
    const { ops } = parseLog(await repo.pathState.readBlob(merged.post.worktree.oid))
    const { rules } = project(ops, { threshold: 1 })
    return [...rules.values()].flatMap((rule) => {
      const cause = rule.cause && line(rule.cause)
      return cause && planned.has(cause) && !previous.has(cause) ? [rule.id] : []
    })
  }
  return []
}

function commitMessage(
  batchId: string | undefined,
  count: number,
  stripped: readonly string[],
  evicted: readonly string[],
): string {
  return [
    `chore(facts): extract ${count} ${count === 1 ? "fact" : "facts"}`,
    "",
    "Generated-By: facts-extractor",
    "Omo-Writer: facts-extractor",
    ...(batchId ? [`Omo-Facts-Batch: ${batchId}`] : []),
    ...stripped.map((path) => `${PROVENANCE_STRIPPED_TRAILER}: ${path}`),
    ...evicted.map((id) => `Omo-Agreement-Evicted: ${id}`),
  ].join("\n")
}

// The paths whose legacy user header this batch dropped, compared between the pre-state blob and the planned file.
async function strippedHeaderPaths(repo: GitMemoryRepo, recovery: FactsApplyRecovery): Promise<string[]> {
  const notes = recovery.paths.filter((entry) => entry.path !== AGREEMENTS_LOG_PATH)
  const before = await repo.readBlobs(notes.flatMap((entry) => (entry.pre.index === null ? [] : [entry.pre.index.oid])))
  const stripped: string[] = []
  for (const entry of notes) {
    const prior = entry.pre.index === null ? undefined : before.get(entry.pre.index.oid)
    const written = await repo.pathState.readBlob(entry.post.worktree.oid)
    if (strippedLegacyUserHeader(prior, written)) stripped.push(entry.path)
  }
  return stripped
}
