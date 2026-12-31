import { DEFAULT_AGREEMENTS_POLICY, type AgreementItem } from "./types"

type Serialize = (item: AgreementItem) => string
export type Proposal = { readonly proposal: string; readonly proposalAt?: string }

export function isAgreementTime(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return false
  if (!Number.isFinite(Date.parse(value))) return false
  const day = value.slice(0, 10)
  return new Date(day).toJSON()?.slice(0, 10) === day
}

function time(value?: string): number {
  const ms = Date.parse(value ?? "")
  return Number.isFinite(ms) ? ms : Date.parse("0000-01-01")
}

export function changeStamp(prior?: string, now = Date.now()): string {
  return new Date(Math.max(now, time(prior) + 1)).toISOString()
}

export function latest(a?: string, b?: string): string | undefined {
  if (!a || !b) return a ?? b
  return (time(a) - time(b) || (a > b ? 1 : -1)) > 0 ? a : b
}

export function liveStatus(
  n: number,
  threshold = DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold,
): "active" | "needs-human" {
  return n >= threshold ? "needs-human" : "active"
}

export function laterProposal(a: Proposal | undefined, b: Proposal): Proposal {
  if (!a) return b
  const order = time(a.proposalAt) - time(b.proposalAt) || (a.proposalAt ?? "").localeCompare(b.proposalAt ?? "")
  return (order || (a.proposal > b.proposal ? 1 : -1)) > 0 ? a : b
}

function human(item: AgreementItem): boolean {
  return item.by === "human" || (item.status === "retired" && !item.cap)
}

// Keep the decision's original time when merging an earlier since into a legacy row.
function decision(item: AgreementItem, since?: string) {
  return {
    id: item.id,
    scope: item.scope,
    by: item.by,
    text: item.text,
    status: item.status === "retired" ? ("retired" as const) : ("active" as const),
    ...(item.cap && { cap: item.cap }),
    ...(item.at || item.since !== since ? { at: item.at ?? new Date(time(item.since)).toISOString() } : {}),
  }
}

function joinAgreement(a: AgreementItem, b: AgreementItem, serialize: Serialize, threshold?: number): AgreementItem {
  if (serialize(a) === serialize(b)) return a
  const since = [a.since, b.since].sort()[0]
  const left = decision(a, since)
  const right = decision(b, since)
  const order =
    Number(human(a)) - Number(human(b)) ||
    Number(!!b.cap) - Number(!!a.cap) ||
    time(a.at ?? a.since) - time(b.at ?? b.since) ||
    Number(b.status === "retired") - Number(a.status === "retired") ||
    (serialize({ ...left, n: 0 }) > serialize({ ...right, n: 0 }) ? 1 : -1)
  const winner = order > 0 ? left : right
  const n = Math.max(a.n, b.n)
  const last = [a.last ?? "", b.last ?? ""].sort()[1]
  const ack = latest(a.ack, b.ack)
  return {
    ...winner,
    n,
    status: winner.status === "retired" ? "retired" : liveStatus(n, threshold),
    ...(since && { since }),
    ...(last && { last }),
    ...(ack && { ack }),
  }
}

export function isDropped(item: AgreementItem, drop?: string): boolean {
  return !!drop && (item.at ? time(item.at) <= time(drop) : (item.since ?? "") < drop.slice(0, 10))
}

export function joinAgreements(
  items: readonly AgreementItem[],
  serialize: Serialize,
  drops: ReadonlyMap<string, string> = new Map(),
  proposals = new Map<string, Proposal>(),
  threshold?: number,
): AgreementItem[] {
  const rows = new Map<string, AgreementItem>()
  for (const { proposal, proposalAt, ...item } of items) {
    if (isDropped(item, drops.get(item.id))) continue
    if (proposal)
      proposals.set(item.id, laterProposal(proposals.get(item.id), { proposal, ...(proposalAt && { proposalAt }) }))
    const prior = rows.get(item.id)
    rows.set(item.id, prior ? joinAgreement(prior, item, serialize, threshold) : item)
  }
  return [...rows.values()].map((row) => {
    // Readers without policy keep the stored flag on a single row.
    const item =
      threshold !== undefined && row.status !== "retired" ? { ...row, status: liveStatus(row.n, threshold) } : row
    const proposal = proposals.get(item.id)
    const drop = drops.get(item.id)
    if (!proposal || (drop && time(proposal.proposalAt) <= time(drop))) return item
    if (item.status === "retired" && !item.cap) return item
    const { cap, ...rule } = item
    return { ...rule, ...proposal, status: cap ? liveStatus(item.n, threshold) : item.status }
  })
}
