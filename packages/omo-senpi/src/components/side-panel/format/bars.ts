/**
 * Filled progress bars. A percentage is a number you have to read; a bar is a
 * quantity you can see at a glance, which is the whole point of a status column.
 */

const FULL = "\u2588"
const EMPTY = "\u2591"
/** Marks a reference point inside the bar, such as where a rolling window should be by now. */
const MARKER = "\u250a"

export interface BarOptions {
  /** Reference point in the same 0..1 space; rendered as a thin marker inside the bar. */
  readonly marker?: number
}

/** Render `ratio` (0..1) as a `width`-cell bar. A non-zero ratio always shows at least a sliver. */
export function bar(ratio: number, width: number, options: BarOptions = {}): string {
  if (!Number.isFinite(width) || width <= 0) return ""
  const clamped = clamp(ratio)
  // Whole cells only: the eighth-width blocks render as a blank cell in some terminal fonts,
  // which showed up as a hole inside the bar. Rounding keeps the bar readable everywhere.
  const filled = Math.min(width, Math.round(clamped * width))
  let cells: string[] = [...FULL.repeat(filled)]
  // A ratio that rounds to nothing would read as "idle" when it is not.
  if (cells.length === 0 && clamped > 0) cells = [FULL]
  while (cells.length < width) cells.push(EMPTY)
  const rendered = cells.slice(0, width)
  const marker = options.marker
  if (marker !== undefined && Number.isFinite(marker)) {
    const at = Math.min(width - 1, Math.floor(clamp(marker) * width))
    rendered[at] = MARKER
  }
  return rendered.join("")
}

function clamp(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return value > 1 ? 1 : value
}
