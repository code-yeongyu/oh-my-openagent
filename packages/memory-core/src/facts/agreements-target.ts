import { agreementLedgerOf, readAgreementsWorktree, renderAgreementsFile } from "../agreements/ledger-file"
import { applyAgreementRecords, type AgreementEvent } from "../agreements/mutate"
import type { AgreementExtractionRecord, AgreementSourceTime, AgreementsPolicy } from "../agreements/types"

export interface AgreementsTarget {
  /** The rendered ledger, or undefined when the records leave it byte-identical (stale reaffirms, refusals). */
  readonly content: string | undefined
  readonly events: readonly AgreementEvent[]
}

export async function renderAgreementsTarget(
  repoDir: string,
  records: readonly AgreementExtractionRecord[],
  policy: AgreementsPolicy,
  sentAt?: AgreementSourceTime,
): Promise<AgreementsTarget> {
  const existing = await readAgreementsWorktree(repoDir)
  return renderAgreementsContent(existing, records, policy, sentAt)
}

export function renderAgreementsContent(
  existing: string | undefined,
  records: readonly AgreementExtractionRecord[],
  policy: AgreementsPolicy,
  sentAt?: AgreementSourceTime,
): AgreementsTarget {
  const ledger = agreementLedgerOf(existing, policy.needsHumanThreshold)
  const { items, events, receipts } = applyAgreementRecords(
    ledger.items,
    records,
    policy,
    ledger.receipts,
    sentAt,
    ledger.drops,
  )
  const content = renderAgreementsFile(existing, items, receipts)
  return { content: content === existing ? undefined : content, events }
}
