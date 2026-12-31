import { decode, ended } from "./row-fields"
import { messageKey, type Op } from "./ops"
import { pictureFile } from "./picture"
import { memoryExpiresAtMs } from "../memfs"
import { sourceEventKey } from "./events"
import { AGREEMENT_MARKER, parseAgreementsLedger } from "./format"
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

function details({ scope, by, status, n, since, last }: AgreementItem) {
  return { scope, by, status, n, ...(since && { since }), ...(last && { last }) }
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
  const until = row && !row.literal && decode(row.text).until
  return {
    ...(projection?.ops && { sources: origins(projection.ops, row?.ids ?? [id]) }),
    ...(until && item && { until, ended: ended(item, now) }),
    ...(members && { members }),
    item: item && details(item),
    fileExpiresAtMs: file === undefined ? undefined : memoryExpiresAtMs(file.frontmatter),
    sourceMatch: source && receiptMatch(projection?.ops, ledger, id, source),
  }
}

function receiptMatch(
  ops: readonly Op[] | undefined,
  { receipts, unparsed }: ReturnType<typeof parseAgreementsLedger>,
  id: string,
  source: AgreementSourceEvent,
) {
  const event = sourceEventKey(id, source)
  if (!ops) return receipts.includes(event)
  if (ops.some((op) => op.op === "used" && op.ev === event)) return true
  if (!receipts.includes(event)) return false
  let other = false
  for (const op of ops) {
    if (!("key" in op) || op.op === "refuse" || op.op === "source" || op.key !== messageKey(source.messageId, op.t))
      continue
    if (op.id === id) return true
    if (receipts.includes(sourceEventKey(op.id, source))) other = true
  }
  if (other) return false
  if (unparsed.some((raw) => AGREEMENT_MARKER.exec(raw)?.[1] === id) && !ops.some((op) => "id" in op && op.id === id))
    return "uncertain"
  return true
}
