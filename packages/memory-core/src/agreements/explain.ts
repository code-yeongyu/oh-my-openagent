import { decode, ended } from "./row-fields"
import type { Op } from "./ops"
import { pictureFile, releasedIds, takeOver } from "./picture"
import { memoryExpiresAtMs } from "../memfs"
import { sourceEventKey } from "./events"
import { parseAgreementsLedger } from "./format"
import type { Projection } from "./project"
import type { AgreementItem, AgreementSourceEvent } from "./types"

interface Origin {
  id: string
  key: string
  speaker: string
}

function origins(ops: readonly Op[], ids: readonly string[]): Origin[] {
  const members = new Set(ids)
  const events = new Set<string>()
  const speakers = new Map<string, Origin>()
  for (const op of ops) {
    if ((op.op === "new" || op.op === "again" || op.op === "breach") && members.has(op.id))
      events.add(JSON.stringify([op.id, op.key, op.t]))
  }
  for (const op of ops) {
    if (op.op !== "source" || !events.has(JSON.stringify([op.id, op.key, op.t]))) continue
    const { id, key, speaker } = op
    const token = JSON.stringify([id, key])
    const prior = speakers.get(token)
    speakers.set(token, { id, key, speaker: prior && prior.speaker !== speaker ? "unknown" : speaker })
  }
  return [...speakers.keys()]
    .sort()
    .map((key) => speakers.get(key))
    .filter((o) => o !== undefined)
}

export interface AgreementExplanation {
  readonly sources?: readonly Origin[]
  readonly ended?: boolean
  readonly until?: string
  readonly members?: readonly { id: string; n: number }[]
  readonly item: Pick<AgreementItem, "scope" | "by" | "status" | "n" | "since" | "last"> | undefined
  readonly fileExpiresAtMs: number | undefined
  readonly sourceMatch: boolean | "uncertain" | undefined
}

/** Receipts survive ack and drop, so check the journal independently of the current item. */
export function explainAgreement(
  content: string | undefined | (Projection & { picture?: string; ops?: readonly Op[] }),
  id: string,
  source?: AgreementSourceEvent,
  now = Date.now(),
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
  const until = item && decode(item.text).until
  return {
    ...(projection?.ops && { sources: origins(projection.ops, row?.ids ?? [id]) }),
    ...(until && item && { until, ended: ended(item, now) }),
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
    sourceMatch: source && receiptMatch(projection?.ops ?? takeOver(picture, []), ledger.receipts, id, source),
  }
}

function receiptMatch(ops: readonly Op[], receipts: readonly string[], id: string, source: AgreementSourceEvent) {
  const aliases = releasedIds(ops)
  const prior = aliases.get(id)
  const matches = (target: string) => receipts.includes(sourceEventKey(target, source))
  if (!prior) return matches(id)
  const shared = [...aliases].filter(([, alias]) => alias === prior)
  const legacy = sourceEventKey(prior, source)
  if (ops.some((op) => op.op === "used" && op.ev === legacy)) return shared.length > 1 ? "uncertain" : true
  if (shared.length === 1) return matches(id) || matches(prior)
  // New writers also leave a compatibility EVENT for the literal id beside the precise receipt.
  if (id === prior && shared.some(([other]) => other !== id && matches(other))) return false
  return matches(id)
}
