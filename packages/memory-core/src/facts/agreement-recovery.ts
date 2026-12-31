import { changeStamp, isDropped } from "../agreements/join"
import { agreementItemsOf, renderAgreementsFile } from "../agreements/ledger-file"
import {
  AGREEMENT_LEDGER_VERSION,
  AGREEMENTS_PATH,
  DEFAULT_AGREEMENTS_POLICY,
  type AgreementsPolicy,
} from "../agreements/types"
import { parseAgreementsLedger } from "../agreements/format"
import { parseMemoryFile } from "../memfs"
import type { GitMemoryRepo } from "../git"
import { renderAgreementsContent } from "./agreements-target"
import type { FactsBatch } from "./extraction"
import { factsRecordsHash, type FactsApplyRecovery } from "./mutation-plan"

export interface AgreementRecoveryInput {
  readonly batch: FactsBatch
  readonly agreementsPolicy?: AgreementsPolicy | undefined
  readonly publishRecovery?: ((recovery: FactsApplyRecovery) => Promise<void>) | undefined
}

// Ownership is checked against the ORIGINAL envelope before this replaces its old, non-deduplicated
// post-image. The transaction can then undo an interrupted old write and publish the migrated image.
export async function upgradeAgreementRecovery(
  repo: GitMemoryRepo,
  recovery: FactsApplyRecovery,
  input: AgreementRecoveryInput | undefined,
): Promise<FactsApplyRecovery> {
  if (recovery.agreementLedgerVersion !== undefined) {
    if (recovery.agreementLedgerVersion !== AGREEMENT_LEDGER_VERSION || recovery.agreementEventVersion !== 1)
      throw new TypeError("Unknown agreement ledger version")
    return recovery
  }
  const ledger = recovery.paths.find((entry) => entry.path === AGREEMENTS_PATH)
  if (ledger === undefined) return recovery
  const prior = ledger.pre.worktree
  const versionedEvents = recovery.agreementEventVersion === 1
  const blobs = await repo.readBlobs([
    ...(prior.kind === "file" ? [prior.oid] : []),
    ...(versionedEvents ? [ledger.post.worktree.oid] : []),
  ])
  const existing = prior.kind === "file" ? blobs.get(prior.oid) : undefined
  if (prior.kind === "file" && existing === undefined) throw new TypeError("Missing legacy agreement pre-image")
  const repaired = versionedEvents
    ? repairEvictions(existing, blobs.get(ledger.post.worktree.oid), input?.agreementsPolicy?.needsHumanThreshold)
    : undefined
  if (versionedEvents && repaired === undefined) return recovery
  if (
    input === undefined ||
    input.publishRecovery === undefined ||
    input.batch.batchId !== recovery.batchId ||
    factsRecordsHash(input.batch.records, input.batch.agreements) !== recovery.recordsHash ||
    input.batch.agreements === undefined
  ) {
    throw new TypeError("Legacy agreement recovery requires its original records and an atomic recovery publisher")
  }
  const content =
    repaired ??
    renderAgreementsContent(existing, input.batch.agreements, input.agreementsPolicy ?? DEFAULT_AGREEMENTS_POLICY)
      .content ??
    existing
  if (content === undefined) throw new TypeError("Legacy agreement recovery has no ledger content")
  const post = {
    index: { ...ledger.post.index, oid: await repo.pathState.hashIndexBlob(AGREEMENTS_PATH, content, true) },
    worktree: { ...ledger.post.worktree, oid: await repo.pathState.hashWorktreeBlob(content, true) },
  }
  return {
    ...recovery,
    agreementEventVersion: 1,
    agreementLedgerVersion: AGREEMENT_LEDGER_VERSION,
    paths: recovery.paths.map((entry) => (entry === ledger ? { ...entry, post } : entry)),
  }
}

// Released facts writers only removed live rows to make room. A matching
// retired row may already have the incoming id, so also canonicalize duplicates.
function repairEvictions(
  before: string | undefined,
  after: string | undefined,
  threshold?: number,
): string | undefined {
  if (after === undefined) throw new TypeError("Missing legacy agreement post-image")
  let duplicate = false
  const ledger = parseAgreementsLedger(
    parseMemoryFile(after).body,
    () => {
      duplicate = true
    },
    threshold,
  )
  // A person's last drop can leave an empty ledger. A released admission
  // always wrote the incoming rule and its receipt.
  if (!ledger.items.length && !ledger.receipts.length) return undefined
  const kept = new Set(ledger.items.map((item) => item.id))
  const victims = agreementItemsOf(before, threshold).filter(
    (item) => item.status !== "retired" && !kept.has(item.id) && !isDropped(item, ledger.drops?.get(item.id)),
  )
  if (!duplicate && !victims.length) return undefined
  return renderAgreementsFile(after, [
    ...ledger.items,
    ...victims.map((item) => ({
      ...item,
      status: "retired" as const,
      cap: "evicted" as const,
      at: changeStamp(item.at),
    })),
  ])
}
