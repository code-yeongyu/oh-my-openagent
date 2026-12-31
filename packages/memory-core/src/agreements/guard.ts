import { parseMemoryFile } from "../memfs"
import { parseAgreementsLedger, type AgreementsLedgerParse } from "./format"
import type { AgreementItem } from "./types"

function protectedLines(body: string): string {
  return body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^<!-- agreement-(retirement|dropped):/.test(line))
    .sort()
    .join("\n")
}

export function describeAgreementsToolViolation(
  before: string | undefined,
  after: string | undefined,
): string | undefined {
  const body = before === undefined ? "" : parseMemoryFile(before).body
  const prior = parseAgreementsLedger(body)
  const itemsBefore = prior.items
  const humanBefore = itemsBefore.filter((item) => item.by === "human")
  if (after === undefined) {
    if (itemsBefore.some((item) => item.status === "retired" || item.proposal))
      return "only your person can drop retired agreements or pending proposals"
    if (protectedLines(body)) return "memory tools cannot remove retirement proposals or drop lines"
    if (prior.receipts.length > 0) {
      return "agreement event receipts cannot be removed by memory tools"
    }
    if (humanBefore.length > 0)
      return "system/agreements.md holds agreements your person wrote; only they can remove them (/agreements drop)"
    const flagged = itemsBefore.find((item) => item.status === "needs-human")
    if (flagged !== undefined)
      return `agreement ${flagged.id} is flagged as needing your person; only they can drop it (/agreements drop)`
    const counted = itemsBefore.find((item) => item.n > 0)
    if (counted) return countedRemoval(counted)
    return itemsBefore.some((item) => item.at || item.ack || item.last)
      ? "memory tools cannot remove a stamped agreement"
      : undefined
  }
  let duplicate: string | undefined
  let parsed: AgreementsLedgerParse
  try {
    const next = parseMemoryFile(after).body
    if (protectedLines(body) !== protectedLines(next))
      return "memory tools cannot edit retirement proposals or drop lines"
    parsed = parseAgreementsLedger(next, (id) => {
      duplicate = id
    })
  } catch (error) {
    return `system/agreements.md is not a valid memory file: ${error instanceof Error ? error.message : String(error)}`
  }
  if (duplicate) return `memory tools must write a single row for agreement ${duplicate}`
  if (parsed.diagnostics.length > 0) return `system/agreements.md is malformed: ${parsed.diagnostics.join("; ")}`
  if (JSON.stringify([...prior.receipts].sort()) !== JSON.stringify([...parsed.receipts].sort())) {
    return "agreement event receipts are maintained by the facts extractor and cannot be edited by memory tools"
  }
  const proposals = (items: readonly AgreementItem[]) =>
    items
      .filter((item) => item.proposal)
      .map((item) => [item.id, item.proposal])
      .sort()
  if (JSON.stringify(proposals(itemsBefore)) !== JSON.stringify(proposals(parsed.items))) {
    return "memory tools cannot edit retirement proposals"
  }
  const archived = (items: readonly AgreementItem[]) =>
    items.filter((item) => item.status === "retired").sort((a, b) => a.id.localeCompare(b.id))
  if (JSON.stringify(archived(itemsBefore)) !== JSON.stringify(archived(parsed.items))) {
    return "only your person can edit retired agreements (/agreements retire or restore)"
  }
  const counted = describeCountTampering(itemsBefore, parsed.items)
  if (counted !== undefined) return counted
  const humanAfter = new Map(parsed.items.filter((item) => item.by === "human").map((item) => [item.id, item]))
  for (const item of humanBefore) {
    const kept = humanAfter.get(item.id)
    if (kept === undefined) return `agreement ${item.id} was written by your person and cannot be removed by automation`
    if (kept.text !== item.text || kept.scope !== item.scope) {
      return `agreement ${item.id} was written by your person and cannot be reworded by automation`
    }
    humanAfter.delete(item.id)
  }
  const forged = [...humanAfter.keys()][0]
  return forged === undefined
    ? undefined
    : `agreement ${forged} is marked by: human, which only /agreements add may write`
}

function describeCountTampering(before: readonly AgreementItem[], after: readonly AgreementItem[]): string | undefined {
  const byId = new Map(after.map((item) => [item.id, item]))
  for (const item of before) {
    const kept = byId.get(item.id)
    if (kept === undefined) {
      if (item.status === "needs-human")
        return `agreement ${item.id} is flagged as needing your person; only they can drop it (/agreements drop)`
      if (item.n > 0) return countedRemoval(item)
      if (item.at || item.ack || item.last) return "memory tools cannot remove a stamped agreement"
      continue
    }
    byId.delete(item.id)
    if (kept.n < item.n)
      return `agreement ${item.id} has a recorded count of ${item.n}; automation cannot lower that count (/agreements ack)`
    if (
      kept.n !== item.n ||
      kept.at !== item.at ||
      kept.ack !== item.ack ||
      kept.last !== item.last ||
      kept.since !== item.since
    )
      return `memory tools cannot edit the count or timestamps of agreement ${item.id}`
    if (item.status === "needs-human" && kept.status !== "needs-human") {
      return `agreement ${item.id} is flagged as needing your person; only they can clear it (/agreements ack)`
    }
    if (kept.status !== item.status) return "memory tools cannot flag agreements"
  }
  for (const item of byId.values()) {
    if (item.at || item.ack || item.last || item.since || item.n !== 0 || item.status !== "active")
      return "memory tools cannot set agreement counts, flags or timestamps"
  }
  return undefined
}

// Removing a counted item and re-adding it later would restart its count at zero.
function countedRemoval(item: AgreementItem): string {
  return `agreement ${item.id} has a recorded count of ${item.n}; automation cannot remove it and restart that count (/agreements drop)`
}
