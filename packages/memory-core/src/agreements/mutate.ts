import { agreementId, normalizeAgreementText, sortAgreements } from "./format"
import { changeStamp, isAgreementTime, liveStatus } from "./join"
import { agreementEventKey, legacyAgreementEvents } from "./events"
import type {
  AgreementExtractionRecord,
  AgreementItem,
  AgreementScope,
  AgreementSourceTime,
  AgreementsPolicy,
} from "./types"

export interface AgreementsMutation {
  readonly items: readonly AgreementItem[]
  readonly newlyFlagged: readonly string[]
  readonly events: readonly AgreementEvent[]
  readonly receipts: readonly string[]
}

export type AgreementEvent =
  | { readonly kind: "evicted"; readonly date: string; readonly item: AgreementItem; readonly forText: string }
  | { readonly kind: "refused"; readonly date: string; readonly text: string; readonly eventKey?: string }
  | { readonly kind: "stale-reaffirm"; readonly date: string; readonly id: string }

export function applyAgreementRecords(
  existing: readonly AgreementItem[],
  records: readonly AgreementExtractionRecord[],
  policy: AgreementsPolicy,
  priorReceipts: readonly string[] = [],
  sentAt?: AgreementSourceTime,
  drops?: ReadonlyMap<string, string>,
): AgreementsMutation {
  const items = [...existing]
  const committed = new Set(existing.filter((item) => item.status === "active").map((item) => item.id))
  // A complaint or proposal in this batch still needs its target even if a new rule came first.
  for (const record of records) if (record.action !== "new") committed.delete(record.id)
  const flagged = new Set<string>()
  const events: AgreementEvent[] = []
  const receipts = new Set(priorReceipts.length === 0 ? legacyAgreementEvents(existing) : priorReceipts)
  const claim = (id: string, record: AgreementExtractionRecord): boolean => {
    // Rewording preserves the original id. A "new" record matching that wording must also
    // remain recognizable after drop, when only its text-derived target id is available.
    const ids = record.action === "new" ? [...new Set([id, agreementId(record.text)])] : [id]
    const keys = ids.map((target) => agreementEventKey(target, record))
    const duplicate = keys.some((key) => receipts.has(key))
    for (const key of keys) receipts.add(key)
    return !duplicate
  }
  const recordBreach = (at: number, record: Extract<AgreementExtractionRecord, { action: "reaffirm" }>): void => {
    const { date, text } = record
    const found = items[at]
    if (found === undefined) return
    const n = found.n + 1
    const reworded = found.by === "agent" && text !== undefined ? text : found.text
    const status = liveStatus(n, policy.needsHumanThreshold)
    if (status === "needs-human" && found.status !== "needs-human") flagged.add(found.id)
    const last = found.last && found.last > date ? found.last : date
    items[at] = {
      ...found,
      n,
      last,
      status,
      ...(reworded !== found.text && { text: reworded, at: changeStamp(found.at) }),
    }
  }
  for (const record of records) {
    if (record.action === "propose-retire") {
      const at = items.findIndex((item) => item.id === record.id)
      const found = items[at]
      if (found && found.status !== "retired" && claim(record.id, record)) {
        items[at] = { ...found, proposal: record.reason, proposalAt: changeStamp(found.proposalAt ?? found.at) }
      }
      continue
    }
    if (record.action === "reaffirm") {
      const at = items.findIndex((item) => item.id === record.id && item.status !== "retired")
      if (at < 0) events.push({ kind: "stale-reaffirm", date: record.date, id: record.id })
      else if (claim(record.id, record)) recordBreach(at, record)
      continue
    }
    const at = findAgreement(items, record.text)
    const found = items[at]
    const id = found?.id ?? agreementId(record.text)
    const eventKey = agreementEventKey(id, record)
    if (
      (found && found.status !== "retired") ||
      receipts.has(eventKey) ||
      (found && receipts.has(agreementEventKey(agreementId(record.text), record)))
    ) {
      claim(id, record)
      continue
    }
    if (found && !sentAfterRetirement(found, record.source && sentAt?.(record.source))) {
      claim(id, record)
      continue
    }
    const created: AgreementItem = found
      ? reactivate(found, changeStamp(found.at), policy.needsHumanThreshold)
      : {
          id,
          scope: record.applies,
          by: "agent",
          text: record.text,
          n: 0,
          at: changeStamp(drops?.get(id)),
          since: record.date,
          last: record.date,
          status: "active",
        }
    if (items.filter((item) => item.status !== "retired").length >= policy.maxItems) {
      const victim = evictionCandidate(items.filter((item) => committed.has(item.id)))
      if (victim === undefined) {
        events.push({ kind: "refused", date: record.date, text: record.text, ...(record.source && { eventKey }) })
        continue
      }
      committed.delete(victim.id)
      items[items.indexOf(victim)] = { ...victim, at: changeStamp(victim.at), status: "retired", cap: "evicted" }
      events.push({ kind: "evicted", date: record.date, item: victim, forText: record.text })
    }
    claim(id, record)
    items[found ? at : items.length] = created
  }
  return { items: sortAgreements(items), newlyFlagged: [...flagged], events, receipts: [...receipts] }
}

/** At the cap retire the oldest committed active agent rule with no recorded breaches. */
function evictionCandidate(items: readonly AgreementItem[]): AgreementItem | undefined {
  return items
    .filter((item) => item.by === "agent" && item.status === "active" && item.n === 0 && !item.proposal)
    .sort((a, b) => (a.last ?? a.since ?? "").localeCompare(b.last ?? b.since ?? "") || a.id.localeCompare(b.id))[0]
}

function sentAfterRetirement(item: AgreementItem, sent?: string): boolean {
  const retired = item.at ?? item.since
  return !!retired && !!sent && isAgreementTime(sent) && Date.parse(sent) > Date.parse(retired)
}

function reactivate(item: AgreementItem, at: string, threshold?: number): AgreementItem {
  const { cap: _cap, ...rest } = item
  return { ...rest, at, status: liveStatus(item.n, threshold) }
}

export function retireAgreement(
  items: readonly AgreementItem[],
  id: string,
  now?: number,
): readonly AgreementItem[] | undefined {
  if (!items.some((item) => item.id === id && item.status !== "retired")) return undefined
  return items.map((item) => {
    if (item.id !== id) return item
    const { proposal: _proposal, proposalAt: _proposalAt, ...rest } = item
    return { ...rest, at: changeStamp(item.at, now), status: "retired" }
  })
}

export function restoreAgreement(
  items: readonly AgreementItem[],
  id: string,
  now?: number,
  threshold?: number,
): readonly AgreementItem[] | undefined {
  if (!items.some((item) => item.id === id && item.status === "retired")) return undefined
  return items.map((item) =>
    item.id === id ? { ...reactivate(item, changeStamp(item.at, now), threshold), by: "human" } : item,
  )
}

export function addHumanAgreement(
  existing: readonly AgreementItem[],
  text: string,
  scope: AgreementScope,
  date: string,
  now?: number,
  threshold?: number,
  drops?: ReadonlyMap<string, string>,
): readonly AgreementItem[] {
  const at = findAgreement(existing, text)
  const found = at >= 0 ? existing[at] : undefined
  const stamp = changeStamp(found?.at ?? drops?.get(agreementId(text)), now)
  const prior = found?.status === "retired" ? reactivate(found, stamp, threshold) : found
  const item: AgreementItem = {
    ...(prior ?? { id: agreementId(text), n: 0, since: date, status: "active" }),
    scope,
    by: "human",
    text,
    at: stamp,
  }
  const rest = existing.filter((_, index) => index !== at)
  return sortAgreements([...rest, item])
}

export function ackAgreement(
  existing: readonly AgreementItem[],
  id: string,
  now?: number,
): readonly AgreementItem[] | undefined {
  if (!existing.some((item) => item.id === id && item.status !== "retired")) return undefined
  return existing.map((item) =>
    item.id === id ? { ...item, n: 0, status: "active", ack: changeStamp(item.ack, now) } : item,
  )
}

export function dropAgreement(existing: readonly AgreementItem[], id: string): readonly AgreementItem[] | undefined {
  if (!existing.some((item) => item.id === id)) return undefined
  return existing.filter((item) => item.id !== id)
}

function findAgreement(items: readonly AgreementItem[], text: string): number {
  const id = agreementId(text)
  const normalized = normalizeAgreementText(text)
  return items.findIndex((item) => item.id === id || normalizeAgreementText(item.text) === normalized)
}
