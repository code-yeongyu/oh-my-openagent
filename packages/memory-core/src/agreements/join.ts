import type { AgreementItem } from "./types"

type Serialize = (item: AgreementItem) => string

export function isAgreementTime(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return false
  if (!Number.isFinite(Date.parse(value))) return false
  const day = value.slice(0, 10)
  return new Date(day).toJSON()?.slice(0, 10) === day
}

function agreementTime(item: AgreementItem): number {
  const time = Date.parse(item.at ?? item.last ?? item.since ?? "")
  return Number.isFinite(time) ? time : Date.parse("0000-01-01")
}

export function changeStamp(previous?: AgreementItem, now = Date.now()): string {
  const prior = previous?.at
  return new Date(prior ? Math.max(now, Date.parse(prior) + 1) : now).toISOString()
}

function human(item: AgreementItem): boolean {
  return item.by === "human" || (item.status === "retired" && !item.cap)
}

function compare(a: AgreementItem, b: AgreementItem, serialize: Serialize): number {
  return (
    Number(human(a)) - Number(human(b)) ||
    Number(!!b.cap) - Number(!!a.cap) ||
    agreementTime(a) - agreementTime(b) ||
    Number(b.status === "retired") - Number(a.status === "retired") ||
    (serialize(a) > serialize(b) ? 1 : -1)
  )
}

export function joinAgreement(a: AgreementItem, b: AgreementItem, serialize: Serialize): AgreementItem {
  if (serialize(a) === serialize(b)) return a
  const since = [a.since, b.since].sort()[0]
  const last = [a.last, b.last]
    .filter((date) => date !== undefined)
    .sort()
    .at(-1)
  const history = {
    n: Math.max(a.n, b.n),
    ...(since && { since }),
    ...(last && { last }),
  }
  // Freeze legacy stamps before merging dates. Compare the serialized rows with
  // shared history so an intermediate join cannot change a later tie-break.
  const candidate = (item: AgreementItem) => ({
    ...item,
    ...history,
    at: item.at ?? new Date(agreementTime(item)).toISOString(),
  })
  const left = candidate(a)
  const right = candidate(b)
  return compare(left, right, serialize) > 0 ? left : right
}

export function joinAgreements(items: readonly AgreementItem[], serialize: Serialize): AgreementItem[] {
  const rows = new Map<string, AgreementItem>()
  for (const item of items) {
    const prior = rows.get(item.id)
    rows.set(item.id, prior ? joinAgreement(prior, item, serialize) : item)
  }
  return [...rows.values()]
}
