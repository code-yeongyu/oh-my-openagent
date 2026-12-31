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
import { admitOversizedFacts } from "./facts-oversized-budget"

export interface AgreementBatch {
  readonly envelope: FactsPayloadEnvelope
  readonly entries: readonly FactsQueueEntry[]
  readonly model?: () => unknown
}

type List = { agreements: FactsKnownAgreement[]; agreements_omitted: number }

// The extra envelope bytes are the same for every entry. Oversized entries also have
// to fit the model's framed context, where JSON escapes cost additional bytes.
function admission({ envelope, entries, model }: AgreementBatch) {
  const base = measureFactsPayloadBytes({ ...envelope, entries: [] })
  let reserved = base
  const large: FactsQueueEntry[] = []
  for (const entry of entries) {
    const payload = { ...envelope, entries: [entry] }
    const bytes = measureFactsPayloadBytes(payload)
    if (bytes <= MAX_FACTS_PAYLOAD_BYTES) reserved = Math.max(reserved, bytes)
    else if (admitOversizedFacts(payload, model?.())) large.push(entry)
  }
  return (list: List) => {
    const bytes = measureFactsPayloadBytes({ ...envelope, ...list, entries: [] })
    if (bytes + reserved - base > MAX_FACTS_PAYLOAD_BYTES) return false
    if (list.agreements.length && bytes + 8192 > MAX_FACTS_PAYLOAD_BYTES) return false
    return large.every((entry) => admitOversizedFacts({ ...envelope, ...list, entries: [entry] }, model?.()))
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
  for (const { id, scope, by, text, n, status } of live) {
    agreements.push({ id, scope, by, text: agreementModelText(text), n, status })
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
