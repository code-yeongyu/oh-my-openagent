import { corrections } from "../agreements/picture"
import { renderChange } from "../agreements/images"
import { publish, readImage } from "../agreements/publication"
import { AGREEMENTS_PATH, DEFAULT_AGREEMENTS_POLICY, ledgerPaths, type AgreementEvent } from "../agreements/types"
import type { GitCommitAuthor, GitMemoryRepo } from "../git"
import { renderAgreementsTarget } from "./agreements-target"
import type { ApplyFactsBatchOptions, FactsBatch } from "./extraction"
import type { FactsApplyRecovery, FactsRecoveryPath } from "./mutation-plan"
import type { FactsRecoveryResult } from "./recovery"

function message(batchId: string, mixed: boolean, events: AgreementEvent[]) {
  return [
    "Update working agreements",
    "",
    "Generated-By: facts-extractor",
    "Omo-Writer: facts-extractor",
    ...(!mixed ? ["Omo-Facts-Batch: " + batchId] : []),
    ...events.flatMap((event) => (event.kind === "evicted" ? ["Omo-Agreement-Evicted: " + event.item.id] : [])),
  ].join("\n")
}

export async function writeAgreements(
  repo: GitMemoryRepo,
  batch: FactsBatch,
  author: GitCommitAuthor,
  options: ApplyFactsBatchOptions,
) {
  const records = batch.agreements
  if (!records?.length) return
  const result = await publish(repo, author, async (before) => {
    const { images, events } = renderAgreementsTarget(before, records, options.agreements ?? DEFAULT_AGREEMENTS_POLICY)
    await options.beforeAgreementCommit?.()
    return { value: events, ...(images && { images }), message: message(batch.batchId, !!batch.records.length, events) }
  })
  for (const event of result?.value ?? []) options.onAgreementEvent?.(event)
  return result?.sha
}

// The old planner already decided. Its picture participates in intake alongside all local copies.
export async function recoverReleased(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
  picture: FactsRecoveryPath,
  author: GitCommitAuthor,
): Promise<FactsRecoveryResult | FactsApplyRecovery> {
  const paths = recovery.paths.filter((entry) => entry.path !== AGREEMENTS_PATH)
  const saved = await readImage(repo, picture.post.worktree.oid)
  const prior = (await repo.log({ grep: [recovery.batchId] })).find(
    (commit) => commit.trailers["Omo-Facts-Batch"] === recovery.batchId,
  )
  if (prior) return { outcome: "committed", sha: prior.sha, affectedPaths: recovery.paths.map((p) => p.path) }
  const pre = await readImage(repo, picture.pre.index?.oid)
  const result = await publish(
    repo,
    author,
    async (before) => ({
      value: true,
      receipt: paths.length === 0,
      images: renderChange(before, { ops: [], corrections: corrections(pre, saved) }),
      message: message(recovery.batchId, !!paths.length, []),
    }),
    saved,
  )
  if (!result?.sha) throw new Error("Missing released ledger commit")
  if (!paths.length) return { outcome: "committed", sha: result.sha, affectedPaths: ledgerPaths }
  // Changing just the ledger cannot invalidate the released transaction's ordinary pre-images.
  const diff = await repo.git.run([
    "diff",
    "--name-only",
    recovery.headBeforeApply,
    result.sha,
    "--",
    ...paths.map((p) => p.path),
  ])
  return { ...recovery, paths, headBeforeApply: diff.stdout ? recovery.headBeforeApply : result.sha }
}
