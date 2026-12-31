import { createHash } from "node:crypto"
import { line, type RuleOp } from "./ops"
import { agreementCount, type AgreementItem } from "./types"

export type Sighting = Extract<RuleOp, { op: "seen" }>

export function sighting({ id, by, scope, text, since, last, n }: AgreementItem): Sighting {
  return { op: "seen", t: since ? Date.parse(since) : 0, id, by, scope, text, n, ...(last && { last }) }
}

export function clearTime(now: number, rows: readonly Sighting[]) {
  return rows.reduce((floor, row) => (row.last ? Math.max(floor, Date.parse(row.last)) : floor), now)
}

export function sightingDigest(row: Sighting): string {
  return createHash("sha256")
    .update(line({ ...row, over: undefined }))
    .digest("hex")
}

export function currentHistory(history: RuleOp[]) {
  const replaced = new Set(history.flatMap((o) => (o.op === "seen" && o.over ? [o.over] : [])))
  return replaced.size ? history.filter((o) => o.op !== "seen" || !replaced.has(sightingDigest(o))) : history
}

export function latestSighting(rows: Sighting[]) {
  return rows
    .sort((a, b) => {
      const order = (a.last ?? "").localeCompare(b.last ?? "") || a.n - b.n
      return order || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0)
    })
    .at(-1)
}

// An imported total can already contain messages counted on this device.
// Each distinct message contributes at most once to each candidate total.
export function estimateCount(history: RuleOp[], rows: Sighting[]) {
  const bases = new Map<string, number>()
  const clears = new Set<string>()
  const clearedKeys = new Set<string>()
  const resets: { day: string; shown: number }[] = []
  for (const o of history) {
    if (o.op === "breach") bases.set(o.key, Math.max(bases.get(o.key) ?? 0, agreementCount(o.base)))
    if (o.op === "ack" || o.op === "drop") {
      for (const key of o.keys) clearedKeys.add(key)
      clears.add(line(o))
      resets.push({ day: new Date(o.t).toISOString().slice(0, 10), shown: o.shown })
    }
  }
  const openBases = [...bases]
    .filter(([key]) => !clearedKeys.has(key))
    .map(([, base]) => base)
    .sort((a, b) => a - b)
  let n = openBases.length
  let seen = 0
  // Walk days backwards. Each clear starts covering sightings at its own day.
  resets.sort((a, b) => a.day.localeCompare(b.day))
  let reset = 0
  for (const row of rows.toSorted((a, b) => (b.last ?? "").localeCompare(a.last ?? ""))) {
    const total = agreementCount(row.n)
    seen = Math.max(seen, total)
    while (resets.length && (resets.at(-1)?.day ?? "") >= (row.last ?? "")) {
      reset = Math.max(reset, resets.pop()?.shown ?? 0)
    }
    n = Math.max(n, Math.max(0, total - reset) + countAtLeast(openBases, total))
  }
  return { n: agreementCount(n), seen, keys: [...bases.keys()].sort(), clears: [...clears].sort() }
}

function countAtLeast(sorted: number[], minimum: number) {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid] < minimum) lo = mid + 1
    else hi = mid
  }
  return sorted.length - lo
}
