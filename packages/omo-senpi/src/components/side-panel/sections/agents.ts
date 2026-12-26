import { compactCost, compactTokens, duration } from "../format/units"
import { truncateVisible } from "../format/truncate"
import type { PanelChild, PanelChildStatus } from "../store"
import type { PanelRow } from "../types"
import { field, heading } from "./layout"

/** Status glyphs: shape carries the state, colour only reinforces it. */
const GLYPH: Record<PanelChildStatus, string> = {
  queued: "◦",
  waiting_for_host: "◌",
  running: "●",
  cancelling: "◌",
  stop_unconfirmed: "!",
  resuming: "‖",
  ending: "‖",
  finished: "✓",
  failed: "✗",
  cancelled: "-",
}

const COLOR: Record<PanelChildStatus, PanelRow["color"]> = {
  queued: "dim",
  waiting_for_host: "warning",
  running: "text",
  cancelling: "warning",
  stop_unconfirmed: "warning",
  resuming: "muted",
  ending: "muted",
  finished: "muted",
  failed: "error",
  cancelled: "dim",
}

function statusDisplay(status: PanelChildStatus): string {
  if (status === "stop_unconfirmed") return "stop unconfirmed - retry"
  if (status === "waiting_for_host") return "waiting for host"
  return status
}

/**
 * Delegated children, newest last. A running child shows its live elapsed time and the
 * last thing it was seen doing; a finished one keeps the time it took.
 */
export function buildAgentRows(children: readonly PanelChild[], now: number, width: number): readonly PanelRow[] {
  if (width <= 0 || children.length === 0) return []
  const running = children.filter((child) => child.status === "running").length
  const waiting = children.filter((child) => child.status === "waiting_for_host").length
  const queued = children.filter((child) => child.status === "queued").length
  const cancelling = children.filter((child) => child.status === "cancelling").length
  const unconfirmed = children.filter((child) => child.status === "stop_unconfirmed").length
  // Parked children are counted on their own: folding them into either side would say the engine is
  // working on something it is holding, or that it finished something it did not.
  const parked = children.filter((child) => child.status === "resuming" || child.status === "ending").length
  const done = children.length - running - waiting - queued - cancelling - unconfirmed - parked
  const summary = [
    running > 0 ? `${running} running` : undefined,
    waiting > 0 ? `${waiting} waiting` : undefined,
    queued > 0 ? `${queued} queued` : undefined,
    cancelling > 0 ? `${cancelling} cancelling` : undefined,
    unconfirmed > 0 ? `${unconfirmed} unconfirmed` : undefined,
    parked > 0 ? `${parked} parked` : undefined,
    `${done} done`,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" · ")
  const rows: PanelRow[] = [heading("AGENTS", summary)]
  for (const child of children) {
    const noElapsed =
      child.status === "resuming" ||
      child.status === "ending" ||
      child.status === "cancelling" ||
      child.status === "stop_unconfirmed" ||
      child.status === "waiting_for_host"
    const elapsed = noElapsed ? undefined : duration((child.finishedAt ?? now) - child.startedAt)
    const head =
      elapsed === undefined
        ? `${GLYPH[child.status]} ${child.name}`
        : `${GLYPH[child.status]} ${child.name}  ${elapsed}`
    const activity =
      child.status === "running"
        ? child.activity
        : child.status === "waiting_for_host"
          ? "waiting for host"
          : child.status === "cancelling"
            ? "cancelling"
            : child.status === "stop_unconfirmed"
              ? "unconfirmed (may run)"
              : undefined
    const text = activity === undefined ? head : `${head}  ${activity}`
    rows.push({
      text: truncateVisible(text, width),
      color: COLOR[child.status],
      action: { kind: "agent", id: child.id },
    })
  }
  return rows
}

/**
 * One child in full, for the viewer a click opens. The row in the column is a summary cut to a
 * narrow width; this is where the parts that did not fit go.
 */
export function buildAgentCardRows(child: PanelChild, now: number): readonly PanelRow[] {
  const rows: PanelRow[] = [
    field(
      "status",
      `${GLYPH[child.status]} ${statusDisplay(child.status)}${child.parkedReason === undefined ? "" : ` (${child.parkedReason})`}`,
      COLOR[child.status],
    ),
  ]
  if (
    child.status !== "resuming" &&
    child.status !== "ending" &&
    child.status !== "cancelling" &&
    child.status !== "stop_unconfirmed" &&
    child.status !== "waiting_for_host"
  )
    rows.push(field("elapsed", duration((child.finishedAt ?? now) - child.startedAt)))
  if (child.parkedReason !== undefined) rows.push(field("reason", child.parkedReason, "muted"))
  if (child.category !== undefined) rows.push(field("category", child.category))
  if (child.model !== undefined) rows.push(field("model", child.model))
  if (child.host !== undefined) rows.push(field("runs", child.host, "muted"))
  if (child.activity !== undefined) rows.push(field("doing", child.activity, "muted"))
  if (child.turns !== undefined) rows.push(field("turns", String(child.turns), "muted"))
  if (child.tokens !== undefined) rows.push(field("tokens", compactTokens(child.tokens), "muted"))
  if (child.cost !== undefined) rows.push(field("cost", compactCost(child.cost), "muted"))
  rows.push(field("id", child.id, "dim"))
  return rows
}
