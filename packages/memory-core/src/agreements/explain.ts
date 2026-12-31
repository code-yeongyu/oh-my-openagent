import { memoryExpiresAtMs, parseMemoryFile } from "../memfs"
import { proposalEventKey, sourceEventKey } from "./events"
import { parseAgreementsLedger } from "./format"
import type { AgreementItem, AgreementSourceEvent } from "./types"

export interface AgreementExplanation {
  readonly item: Pick<AgreementItem, "scope" | "by" | "status" | "n" | "since" | "last"> | undefined
  readonly fileExpiresAtMs: number | undefined
  readonly sourceMatch: boolean | undefined
}

/** Receipts survive ack and drop, so check the journal independently of the current item. */
export function explainAgreement(
  content: string | undefined,
  id: string,
  source?: AgreementSourceEvent,
): AgreementExplanation {
  const file = content === undefined ? undefined : parseMemoryFile(content)
  const ledger = parseAgreementsLedger(file?.body ?? "")
  const item = ledger.items.find((entry) => entry.id === id)
  return {
    item:
      item === undefined
        ? undefined
        : {
            scope: item.scope,
            by: item.by,
            status: item.status,
            n: item.n,
            ...(item.since === undefined ? {} : { since: item.since }),
            ...(item.last === undefined ? {} : { last: item.last }),
          },
    fileExpiresAtMs: file === undefined ? undefined : memoryExpiresAtMs(file.frontmatter),
    sourceMatch:
      source === undefined
        ? undefined
        : ledger.receipts.includes(sourceEventKey(id, source)) ||
          ledger.receipts.includes(proposalEventKey(id, source)),
  }
}
