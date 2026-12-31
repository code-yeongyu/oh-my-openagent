import { line, parseLog } from "../agreements/ops"
import { reconcile, renderChange, type Images } from "../agreements/images"
import { readImage, ledgerPaths, planImages, readImages, readSurfaces } from "../agreements/publication"
import {
  AGREEMENTS_LOG_PATH,
  AGREEMENTS_PATH,
  DEFAULT_AGREEMENTS_POLICY,
  type AgreementsPolicy,
} from "../agreements/types"
import type { GitMemoryRepo, MemoryCommit } from "../git"
import { sameIdentity } from "./recovery-ownership"
import { renderAgreementsTarget } from "./agreements-target"
import type { FactsBatch } from "./extraction"
import type { FactsApplyRecovery } from "./mutation-plan"

export interface AgreementRecoveryInput {
  readonly batch: FactsBatch
  readonly agreementsPolicy?: AgreementsPolicy | undefined
  readonly publishRecovery?: ((recovery: FactsApplyRecovery) => Promise<void>) | undefined
}

// An interrupted setter sequence can be captured by sync between the
// log and picture writes. Its committed messages still own their EVENTs.
async function messagesLanded(repo: GitMemoryRepo, parent: string, before: Images, plan: Images) {
  const previous = new Set(parseLog(before.log ?? "").ops.map(line))
  const additions = parseLog(plan.log ?? "").ops.filter(
    (op) => op.op !== "seen" && op.op !== "used" && !previous.has(line(op)),
  )
  if (!additions.length) return false
  const oid = (await repo.lsTreeBlobs(parent)).find((entry) => entry.path === AGREEMENTS_LOG_PATH)?.oid
  const committed = new Set(parseLog((await readImage(repo, oid)) ?? "").ops.map(line))
  return additions.every((op) => committed.has(line(op)))
}

export async function unionAgreementRecovery(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
  parent: string,
  committed: MemoryCommit | undefined,
  input?: AgreementRecoveryInput,
) {
  const entries = recovery.paths.filter((entry) => ledgerPaths.includes(entry.path))
  const current = await repo.pathState.captureAll(ledgerPaths)
  const read = (side: "pre" | "post") => readImages(repo, new Map(entries.map((entry) => [entry.path, entry[side]])))
  const before = await read("pre")
  let plan = await read("post")
  // A retry may be holding an earlier envelope. The receipt identifies the
  // decision that actually reached HEAD, including a released plan's intake.
  if (committed) {
    const tree = await repo.lsTreeBlobs(committed.sha)
    const image = (path: string) => readImage(repo, tree.find((entry) => entry.path === path)?.oid)
    const log = await image(AGREEMENTS_LOG_PATH)
    if (log !== undefined) plan = { log, picture: await image(AGREEMENTS_PATH) }
  }
  const now = await readSurfaces(repo, parent, current, entries)
  if (recovery.agreementLogVersion === 1 && entries.length !== ledgerPaths.length)
    throw new TypeError("Incomplete agreement recovery")
  const records = input?.batch.agreements ?? recovery.agreementRecords
  const owned = entries.every((entry) => {
    const state = current.get(entry.path)
    return (
      [entry.pre, entry.post].some((side) => sameIdentity(side.index, state?.index)) &&
      [entry.pre, entry.post].some((side) => sameIdentity(side.worktree, state?.worktree))
    )
  })
  const changed =
    !owned || (parent !== recovery.headBeforeApply && (now.log !== before.log || now.picture !== before.picture))
  // Released plans only have a picture. For modern, unpublished plans the
  // stored messages are the intent. Re-evaluate them against the new rows.
  if (
    !committed &&
    changed &&
    recovery.agreementLogVersion === 1 &&
    records?.length &&
    !(await messagesLanded(repo, parent, before, plan))
  ) {
    const policy = {
      needsHumanThreshold: recovery.agreementThreshold ?? DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold,
      maxItems: recovery.agreementLimit ?? DEFAULT_AGREEMENTS_POLICY.maxItems,
    }
    const base =
      parent === recovery.headBeforeApply
        ? now
        : reconcile(now, before, renderChange(before, { ops: [] }), policy.needsHumanThreshold)
    const images =
      renderAgreementsTarget(base, records, policy).images ??
      renderChange(base, { ops: [] }, policy.needsHumanThreshold)
    return { paths: await planImages(repo, current, images), revised: true }
  }
  return {
    paths: await planImages(repo, current, reconcile(now, before, plan, recovery.agreementThreshold)),
    revised: false,
  }
}
