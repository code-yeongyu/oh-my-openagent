import { readFile } from "../fs/resilient"
import { join } from "node:path"

import { agreementItemsOf, readAgreementsAt, readAgreementsWorktree } from "../agreements/ledger-file"
import { AGREEMENTS_PATH } from "../agreements/types"
import { StrandedWorktreeSwapError, type GitCommitAuthor, type GitMemoryRepo, type MemoryCommit } from "../git"
import { PROVENANCE_STRIPPED_TRAILER, strippedLegacyUserHeader } from "../tools/claim-frontmatter"
import type { FactsApplyRecovery } from "./mutation-plan"
import { FactsMutationTransaction, FactsOwnershipLostError } from "./recovery-mutation"
import { captureOwnedFactsState, sameFactsOwnedState } from "./recovery-ownership"
import { upgradeAgreementRecovery, type AgreementRecoveryInput } from "./agreement-recovery"

const BATCH_TRAILER = "Omo-Facts-Batch"

export type FactsRecoveryResult =
  | { readonly outcome: "committed"; readonly sha: string; readonly affectedPaths: readonly string[] }
  | { readonly outcome: "parent_dirty"; readonly detail?: string }

export async function findFactsBatchReceipt(repo: GitMemoryRepo, batchId: string): Promise<MemoryCommit | undefined> {
  // git drops the commits that cannot match, so the whole history is not parsed here. Name and value are separate
  // patterns because a trailer matches whatever the spacing after its colon.
  const candidates = await repo.log({ grep: [BATCH_TRAILER, batchId] })
  return candidates.find((commit) => commit.trailers[BATCH_TRAILER] === batchId)
}

export async function applyFactsRecovery(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
  recordCount: number,
  author: GitCommitAuthor,
  agreementInput?: AgreementRecoveryInput,
): Promise<FactsRecoveryResult> {
  let observed
  try {
    observed = await captureOwnedFactsState(repo, recovery)
  } catch (error) {
    if (error instanceof StrandedWorktreeSwapError && !error.waiting)
      return { outcome: "parent_dirty", detail: error.message }
    throw error
  }
  if (observed === undefined) return { outcome: "parent_dirty" }
  const boundary = await captureOwnedFactsState(repo, recovery)
  if (boundary === undefined || !sameFactsOwnedState(observed, boundary)) return { outcome: "parent_dirty" }
  const effective = await upgradeAgreementRecovery(repo, recovery, agreementInput)
  let transaction = new FactsMutationTransaction(repo, recovery, boundary)
  try {
    await transaction.restorePreState()
    if (effective !== recovery) {
      // Publish only after removing old partial writes. A restart then sees either the old
      // envelope's pre-state or the new envelope's pre/post-state, never an unowned third image.
      await agreementInput?.publishRecovery?.(effective)
      transaction = new FactsMutationTransaction(
        repo,
        effective,
        new Map(effective.paths.map((entry) => [entry.path, entry.pre])),
      )
    }
    await transaction.applyPostState()
    const result = await repo.commitPrepared(
      effective.paths.map((entry) => entry.path),
      commitMessage(
        effective.batchId,
        recordCount,
        await strippedHeaderPaths(repo, effective),
        await evictedAgreementIds(repo, effective),
      ),
      author,
    )
    return { outcome: "committed", sha: result.sha, affectedPaths: recovery.paths.map((entry) => entry.path) }
  } catch (error) {
    await transaction.rollback()
    if (error instanceof FactsOwnershipLostError)
      return {
        outcome: "parent_dirty",
        ...(error.recoveryPath === undefined ? {} : { detail: `Foreign entry retained at ${error.recoveryPath}` }),
      }
    throw error
  }
}

// The facts lane removes an agreement only by evicting it at the cap; each removal is named in the commit.
async function evictedAgreementIds(repo: GitMemoryRepo, recovery: FactsApplyRecovery): Promise<readonly string[]> {
  if (!recovery.paths.some((entry) => entry.path === AGREEMENTS_PATH)) return []
  const after = new Set(agreementItemsOf(await readAgreementsWorktree(repo.dir)).map((item) => item.id))
  const before = agreementItemsOf(await readAgreementsAt(repo, recovery.headBeforeApply))
  return before.filter((item) => !after.has(item.id)).map((item) => item.id)
}

function commitMessage(
  batchId: string,
  count: number,
  stripped: readonly string[],
  evicted: readonly string[],
): string {
  return [
    `chore(facts): extract ${count} ${count === 1 ? "fact" : "facts"}`,
    "",
    "Generated-By: facts-extractor",
    "Omo-Writer: facts-extractor",
    `${BATCH_TRAILER}: ${batchId}`,
    ...stripped.map((path) => `${PROVENANCE_STRIPPED_TRAILER}: ${path}`),
    ...evicted.map((id) => `Omo-Agreement-Evicted: ${id}`),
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
