import { readFile } from "../fs/resilient"
import { join } from "node:path"

import { agreementItemsOf, readAgreementsAt, readAgreementsWorktree } from "../agreements/ledger-file"
import { ledgerPaths, stillMatches } from "../agreements/publication"
import { parseLog, line, AGREEMENTS_LOG_PATH } from "../agreements/ops"
import { project } from "../agreements/project"
import { AGREEMENTS_PATH } from "../agreements/types"
import { StrandedWorktreeSwapError, type GitCommitAuthor, type GitMemoryRepo, type MemoryCommit } from "../git"
import { PROVENANCE_STRIPPED_TRAILER, strippedLegacyUserHeader } from "../tools/claim-frontmatter"
import type { FactsApplyRecovery } from "./mutation-plan"
import { FactsMutationTransaction } from "./recovery-mutation"
import { captureOwnedFactsState, sameFactsOwnedState } from "./recovery-ownership"
import { unionAgreementRecovery, upgradeAgreementRecovery, type AgreementRecoveryInput } from "./agreement-recovery"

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
  attempt = 1,
): Promise<FactsRecoveryResult> {
  const union = recovery.agreementLogVersion === 1
  const retry = () => {
    if (attempt >= 3) throw new Error("Agreement files moved during facts recovery")
    return applyFactsRecovery(repo, recovery, recordCount, author, agreementInput, attempt + 1)
  }
  let observed
  try {
    observed = await captureOwnedFactsState(repo, recovery)
  } catch (error) {
    if (!union && StrandedWorktreeSwapError.is(error) && !error.waiting)
      return { outcome: "parent_dirty", detail: error.message }
    throw error
  }
  if (observed === undefined) return { outcome: "parent_dirty" }
  const boundary = await captureOwnedFactsState(repo, recovery)
  if (boundary === undefined) return { outcome: "parent_dirty" }
  if (!sameFactsOwnedState(observed, boundary)) return union ? retry() : { outcome: "parent_dirty" }
  const effective = union
    ? await unionAgreementRecovery(repo, recovery, boundary)
    : await upgradeAgreementRecovery(repo, recovery, agreementInput)
  let transaction = new FactsMutationTransaction(repo, union ? effective : recovery, boundary)
  try {
    await transaction.restorePreState()
    if (!union && effective !== recovery) {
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
    const message = commitMessage(
      effective.batchId,
      recordCount,
      await strippedHeaderPaths(repo, effective),
      await evictedAgreementIds(repo, effective, recovery),
    )
    if (union) {
      const agreements = effective.paths.filter((entry) => ledgerPaths.includes(entry.path))
      if (!(await stillMatches(repo, agreements, "post"))) {
        await transaction.rollback()
        return retry()
      }
      if (!(await repo.status()).trim()) {
        const sha = await repo.head()
        if (!sha) throw new Error("Missing facts HEAD")
        return { outcome: "committed", sha, affectedPaths: effective.paths.map((entry) => entry.path) }
      }
    }
    const result = await repo.commitPrepared(
      effective.paths.map((entry) => entry.path),
      message,
      author,
    )
    return { outcome: "committed", sha: result.sha, affectedPaths: recovery.paths.map((entry) => entry.path) }
  } catch (error) {
    await transaction.rollback()
    if (error instanceof Error && error.name === "FactsOwnershipLostError") {
      if (union && "path" in error && typeof error.path === "string" && ledgerPaths.includes(error.path)) return retry()
      const recoveryPath = "recoveryPath" in error ? error.recoveryPath : undefined
      return {
        outcome: "parent_dirty",
        ...(recoveryPath === undefined ? {} : { detail: `Foreign entry retained at ${recoveryPath}` }),
      }
    }
    throw error
  }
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
    `Omo-Facts-Batch: ${batchId}`,
    ...stripped.map((path) => `${PROVENANCE_STRIPPED_TRAILER}: ${path}`),
    ...evicted.map((id) => `Omo-Agreement-Evicted: ${id}`),
  ].join("\n")
}

// The paths whose legacy user header this batch dropped, compared between the pre-state blob and the written file.
async function strippedHeaderPaths(repo: GitMemoryRepo, recovery: FactsApplyRecovery): Promise<string[]> {
  const notes = recovery.paths.filter((entry) => entry.path !== AGREEMENTS_LOG_PATH)
  const before = await repo.readBlobs(notes.flatMap((entry) => (entry.pre.index === null ? [] : [entry.pre.index.oid])))
  const stripped: string[] = []
  for (const entry of notes) {
    const prior = entry.pre.index === null ? undefined : before.get(entry.pre.index.oid)
    const written = await readFile(join(repo.dir, entry.path), "utf8")
    if (strippedLegacyUserHeader(prior, written)) stripped.push(entry.path)
  }
  return stripped
}
