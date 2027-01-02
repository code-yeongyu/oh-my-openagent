import { effectiveLog } from "./effective-log"
import { decode, ended, withCreationFields } from "./row-fields"
import { messageKey, recordedMessage, type Op } from "./ops"
import { pictureFile } from "./picture"
import { memoryExpiresAtMs } from "../memfs"
import { legacyAgreementEventKey, sourceEventKey } from "./events"
import { parseAgreementsLedger, releasedAgreementId } from "./format"
import type { Projection } from "./project"
import type { AgreementItem, AgreementSourceEvent } from "./types"

interface Origin {
  id: string
  key: string
  speaker: string
  quote?: string
}

function origins(ops: readonly Op[], ids: readonly string[]): Origin[] {
  const members = new Set(ids)
  const events = new Set<string>()
  const speakers = new Map<string, Origin>()
  for (const op of ops) {
    if ((op.op === "new" || op.op === "again" || op.op === "breach" || op.op === "propose") && members.has(op.id))
      events.add(JSON.stringify([op.id, op.key, op.t]))
  }
  for (const op of ops) {
    if (op.op !== "source" || !events.has(JSON.stringify([op.id, op.key, op.t]))) continue
    const { id, key, speaker, quote } = op
    const token = JSON.stringify([id, key])
    const prior = speakers.get(token)
    speakers.set(token, {
      id,
      key,
      speaker: prior && prior.speaker !== speaker ? "unknown" : speaker,
      ...((quote ?? prior?.quote) && { quote: quote ?? prior?.quote }),
    })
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
    ...(projection?.ops && { sources: origins(effectiveLog(projection.ops).ops, row?.ids ?? [id]) }),
    ...(until && item && { until, ended: ended(item, now) }),
    ...(members && { members }),
    item: item && details(item),
    fileExpiresAtMs: file === undefined ? undefined : memoryExpiresAtMs(file.frontmatter),
    sourceMatch: source && receiptMatch(projection, ledger, id, source),
  }
}

function receiptMatch(
  view: (Projection & { ops?: readonly Op[] }) | undefined,
  { receipts, items }: ReturnType<typeof parseAgreementsLedger>,
  id: string,
  source: AgreementSourceEvent,
) {
  const event = sourceEventKey(id, source)
  const row = items.find((item) => item.id === id)
  const legacy = row?.last && legacyAgreementEventKey(id, row.last)
  if (!view?.ops) {
    if (receipts.includes(event)) return true
    return legacy && receipts.includes(legacy) ? "uncertain" : false
  }
  const ops = effectiveLog(view.ops).ops
  const times = new Set<number>()
  let released = false
  let dateOnly = false
  for (const op of ops) {
    if (op.op !== "used") continue
    if (op.ev === legacy) dateOnly = true
    if (op.ev !== event) continue
    if (op.sent === undefined) released = true
    else times.add(op.sent)
  }
  const sent = source.sentAt === undefined ? undefined : Date.parse(source.sentAt)
  const candidates = new Set<string>()
  for (const op of ops) {
    if (!recordedMessage(op) || op.key !== messageKey(source.messageId, op.t)) continue
    if (op.id === id && times.has(op.t) && (sent === undefined || sent === op.t)) return true
    candidates.add(op.id)
  }
  if (candidates.has(id) || times.size) return "uncertain"
  if (!released) return dateOnly ? "uncertain" : false
  for (const row of items) {
    if (row.log && !view.rules.has(row.id) && (row.id === id || releasedAgreementId(row.text) === id))
      return "uncertain"
  }
  for (const op of ops) {
    if (!("text" in op) || !op.text || op.op === "refuse" || !candidates.has(op.id)) continue
    if (releasedAgreementId(op.text) === id) return "uncertain"
    const rule = view.rules.get(op.id)
    const wording = rule && !rule.literal && withCreationFields(rule.text, op.text)
    if (wording && releasedAgreementId(wording) === id) return "uncertain"
  }
  return true
}
