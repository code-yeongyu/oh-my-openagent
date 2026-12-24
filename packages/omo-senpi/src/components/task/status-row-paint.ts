import { excerptRendererText, rendererVisibleWidth } from "@oh-my-opencode/senpi-task"

import { type PulseTheme, pulseMark } from "../pulse-mark"
import type { LiveRowCells } from "./status-row-format"

// The widget host pads each line by one column on both sides.
export const HOST_PADDING = 2
const GAP = 2
const NAME_SHARE = 0.4
// Below this much room for the activity, the route and then the stats leave the row.
const ACTIVITY_COMFORT = 24
const ACTIVITY_MIN = 8

/** A running child's mark pulses in brightness; a parked one keeps its still mark. */
export function paintMark(row: LiveRowCells, now: number, theme: PulseTheme): string {
  return row.still ? theme.fg("warning", row.mark) : pulseMark(now, theme, "accent")
}

/**
 * One live row in columns: the task name (as wide as the longest one, so the activities line up), what it does now,
 * and the receding route, stats and elapsed time at the right edge. Undefined when the terminal is too narrow for them.
 */
export function paintLiveRow(
  row: LiveRowCells,
  layout: { readonly width: number; readonly nameWidth: number; readonly now: number; readonly theme: PulseTheme },
): string | undefined {
  const { theme } = layout
  const width = layout.width - HOST_PADDING
  const nameWidth = Math.min(layout.nameWidth, Math.floor(width * NAME_SHARE))
  const activityStart = rendererVisibleWidth(row.mark) + 1 + nameWidth + GAP
  // A parked row has nothing else to say, so its route makes room for the whole recovery text.
  const activityWidth = rendererVisibleWidth(row.activity)
  const comfort = row.still ? activityWidth : Math.min(ACTIVITY_COMFORT, activityWidth)

  const facts = [row.target, ...row.stats, ...(row.elapsed === undefined ? [] : [row.elapsed])]
  const roomBeside = (shown: readonly string[]) =>
    width - activityStart - (shown.length === 0 ? 0 : GAP + rendererVisibleWidth(shown.join(" \u00b7 ")))
  const keptFacts = row.elapsed === undefined ? 0 : 1
  while (facts.length > keptFacts && roomBeside(facts) < comfort) facts.shift()
  const room = roomBeside(facts)
  if (!(room >= ACTIVITY_MIN)) return undefined

  const name = excerptRendererText(row.identity, nameWidth)
  const activity = excerptRendererText(row.activity, room)
  const pad = (text: string, columns: number) => " ".repeat(Math.max(0, columns - rendererVisibleWidth(text)))
  const tone = row.still ? "warning" : "muted"
  return [
    paintMark(row, layout.now, theme),
    ` ${theme.fg("text", name)}${pad(name, nameWidth + GAP)}`,
    theme.fg(tone, activity),
    ...(facts.length === 0 ? [] : [pad(activity, room + GAP), theme.fg("dim", facts.join(" \u00b7 "))]),
  ].join("")
}
