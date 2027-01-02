import {
  agreementModelText,
  ended,
  MAX_FACTS_PAYLOAD_BYTES,
  measureFactsPayloadBytes,
  type AgreementItem,
  type FactsKnownAgreement,
  type FactsPayloadEnvelope,
  type FactsQueueEntry,
} from "@oh-my-opencode/memory-core"
import { admitOversizedFacts, childRequestFits, selectFactsRequest } from "./facts-oversized-budget"

export interface AgreementBatch {
  readonly envelope: FactsPayloadEnvelope
  readonly entries: readonly FactsQueueEntry[]
  readonly now?: Date
  readonly model?: () => unknown
}

type List = { agreements: FactsKnownAgreement[]; agreements_omitted: number }

function admission({ envelope, entries, model, now = new Date() }: AgreementBatch) {
  const capacity = model?.()
  const { selected } = selectFactsRequest({ entries, envelope, now }, capacity)
  const baseBytes = measureFactsPayloadBytes({ ...envelope, entries: [] })
  let reserved = measureFactsPayloadBytes({ ...envelope, entries: selected })
  const large: FactsQueueEntry[] = []
  for (const entry of entries) {
    const payload = { ...envelope, entries: [entry] }
    const bytes = measureFactsPayloadBytes(payload)
    if (bytes <= MAX_FACTS_PAYLOAD_BYTES) reserved = Math.max(bytes, reserved)
    if (!selected.includes(entry) && admitOversizedFacts(payload, capacity)) large.push(entry)
  }
  return (list: List) => {
    if (entries.length && !selected.length && !large.length) return false
    const base = { ...envelope, ...list }
    const extra = measureFactsPayloadBytes({ ...base, entries: [] }) - baseBytes
    const required = list.agreements.length ? Math.max(reserved, baseBytes + 8192) : reserved
    if (required + extra > MAX_FACTS_PAYLOAD_BYTES) return false
    if (selected.length && childRequestFits({ ...base, entries: selected }, capacity) === false) return false
    return large.every((entry) => admitOversizedFacts({ ...base, entries: [entry] }, capacity))
  }
}

export function budgetAgreements(rows: readonly AgreementItem[], batch?: AgreementBatch) {
  const now = Date.now()
  const live = rows.filter((row) => !ended(row, now))
  live.sort(
    (a, b) =>
      Number(b.status === "needs-human") - Number(a.status === "needs-human") ||
      Number(b.by === "human") - Number(a.by === "human") ||
      (b.last ?? b.since ?? "").localeCompare(a.last ?? a.since ?? "") ||
      a.id.localeCompare(b.id),
  )
  const agreements: FactsKnownAgreement[] = []
  const list = (count: number) => ({ agreements: agreements.slice(0, count), agreements_omitted: live.length - count })
  for (const row of live) {
    const { id, scope, by, n, status } = row
    agreements.push({ id, scope, by, text: agreementModelText(row), n, status })
    if (Buffer.byteLength(JSON.stringify(list(agreements.length), null, 2)) > 48 * 1024) {
      agreements.pop()
      break
    }
  }
  const full = list(agreements.length)
  if (!batch) return full
  const fits = admission(batch)
  if (fits(full)) return full
  if (!fits(list(0))) return {}
  let low = 0
  let high = agreements.length
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (fits(list(mid))) low = mid
    else high = mid
  }
  return list(low)
}
