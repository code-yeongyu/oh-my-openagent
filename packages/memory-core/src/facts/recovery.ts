import { readFile } from "../fs/resilient"
import { join } from "node:path"

import { settleLedger } from "../agreements/publication"
import { AGREEMENTS_PATH } from "../agreements/types"
import { StrandedWorktreeSwapError, type GitCommitAuthor, type GitMemoryRepo, type MemoryCommit } from "../git"
import { PROVENANCE_STRIPPED_TRAILER, strippedLegacyUserHeader } from "../tools/claim-frontmatter"
import type { FactsApplyRecovery } from "./mutation-plan"
import { FactsMutationTransaction } from "./recovery-mutation"
import { captureOwnedFactsState, sameFactsOwnedState } from "./recovery-ownership"
import { recoverReleased } from "./agreement-recovery"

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
): Promise<FactsRecoveryResult> {
  await settleLedger(repo.dir)
  const released = recovery.paths.find((entry) => entry.path === AGREEMENTS_PATH)
  if (released) {
    const result = await recoverReleased(repo, recovery, released, author)
    if ("outcome" in result) return result
    await settleLedger(repo.dir)
    recovery = result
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
  if (boundary === undefined || !sameFactsOwnedState(observed, boundary)) return { outcome: "parent_dirty" }
  const transaction = new FactsMutationTransaction(repo, recovery, boundary)
  try {
    await transaction.restorePreState()
    await transaction.applyPostState()
    const result = await repo.commitPrepared(
      recovery.paths.map((entry) => entry.path),
      commitMessage(recovery.batchId, recordCount, await strippedHeaderPaths(repo, recovery)),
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

function commitMessage(batchId: string, count: number, stripped: readonly string[]): string {
  return [
    `chore(facts): extract ${count} ${count === 1 ? "fact" : "facts"}`,
    "",
    "Generated-By: facts-extractor",
    "Omo-Writer: facts-extractor",
    `Omo-Facts-Batch: ${batchId}`,
    ...stripped.map((path) => `${PROVENANCE_STRIPPED_TRAILER}: ${path}`),
  ].join("\n")
}

// The paths whose legacy user header this batch dropped, compared between the pre-state blob and the written file.
async function strippedHeaderPaths(repo: GitMemoryRepo, recovery: FactsApplyRecovery): Promise<string[]> {
  const before = await repo.readBlobs(
    recovery.paths.flatMap((entry) => (entry.pre.index === null ? [] : [entry.pre.index.oid])),
  )
  const stripped: string[] = []
  for (const entry of recovery.paths) {
    const prior = entry.pre.index === null ? undefined : before.get(entry.pre.index.oid)
    const written = await readFile(join(repo.dir, entry.path), "utf8")
    if (strippedLegacyUserHeader(prior, written)) stripped.push(entry.path)
  }
  return stripped
}
