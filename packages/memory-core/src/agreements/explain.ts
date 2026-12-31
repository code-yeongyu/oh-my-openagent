import { pictureFile } from "./picture"
import { memoryExpiresAtMs } from "../memfs"
import { sourceEventKey } from "./events"
import { parseAgreementsLedger } from "./format"
import type { Projection } from "./project"
import type { AgreementItem, AgreementSourceEvent } from "./types"

export interface AgreementExplanation {
  readonly members?: readonly { id: string; n: number }[]
  readonly item: Pick<AgreementItem, "scope" | "by" | "status" | "n" | "since" | "last"> | undefined
  readonly fileExpiresAtMs: number | undefined
  readonly sourceMatch: boolean | undefined
}

/** Receipts survive ack and drop, so check the journal independently of the current item. */
export function explainAgreement(
  content: string | undefined | (Projection & { picture?: string }),
  id: string,
  source?: AgreementSourceEvent,
): AgreementExplanation {
  const projection = typeof content === "object" ? content : undefined
  const picture = typeof content === "object" ? content.picture : content
  const file = picture === undefined ? undefined : pictureFile(picture)
  const ledger = parseAgreementsLedger(file?.body ?? "")
  const row =
    projection &&
    [...projection.rows, ...projection.evicted, ...projection.retired].find((entry) => entry.ids.includes(id))
  const item = projection ? row : ledger.items.find((entry) => entry.id === id)
  const members = row?.ids.map((key) => ({ id: key, n: projection?.rules.get(key)?.n ?? 0 }))
  return {
    ...(members && { members }),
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
    sourceMatch: source === undefined ? undefined : ledger.receipts.includes(sourceEventKey(id, source)),
  }
}
