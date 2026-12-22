import { UNREAD } from "../sentinel/selftest-judge.ts"
import { type Cell, type CellResult, SIGNAL_IDS } from "./vocabulary.ts"

export function leaseProblem(cell: Cell, result: CellResult): string | undefined {
  if (cell.mode === "background" && result.journal.space.signal === "happened") return "background cell changed Space"
  const lease = result.lease
  if (lease === undefined) {
    return cell.mode === "foreground" ? "foreground lease cell is missing lease evidence" : undefined
  }
  if (lease.mode !== cell.mode) return `lease mode ${lease.mode} does not match catalog mode ${cell.mode}`
  if (cell.mode === "foreground" && !lease.displayVisible) {
    const happened = SIGNAL_IDS.filter((signal) => result.journal[signal].signal === "happened")
    if (happened.length > 0) return `hidden-display lease had interference: ${happened.join(",")}`
  }
  const unread = SIGNAL_IDS.filter((signal) => UNREAD.has(lease.origin[signal]) || UNREAD.has(lease.afterLease[signal]))
  if (unread.length > 0) return `lease signals were not read: ${unread.join(",")}`
  const changed = SIGNAL_IDS.filter((signal) => lease.origin[signal] !== lease.afterLease[signal])
  return changed.length > 0 ? `post-lease signals changed from origin: ${changed.join(",")}` : undefined
}
