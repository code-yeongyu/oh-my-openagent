import { sanitizeTerminalText } from "./format/sanitize"
import { padVisible, truncateVisible, visibleWidth } from "./format/truncate"
import { withActionLink } from "./links"
import type { PanelComponent, PanelRow, PanelRowSource, PanelTheme } from "./types"

type StyledPart = { readonly text: string; readonly color?: string }

/** Paints a row part by part, cutting to the column width while the parts are still plain text. */
function paintSegments(parts: readonly StyledPart[], width: number, paint: PanelTheme | undefined): string {
  let room = width
  let out = ""
  for (const part of parts) {
    if (room <= 0) break
    const plain = truncateVisible(sanitizeTerminalText(part.text), room)
    if (plain === "") continue
    // "white" is an explicit bright-white SGR: this terminal theme renders its own default
    // foreground and its `text` colour as green, so neither can carry "white".
    out +=
      part.color === "white"
        ? `\u001b[97m${plain}\u001b[0m`
        : part.color === "orange"
          ? `\u001b[38;5;208m${plain}\u001b[0m`
        : part.color === undefined || paint === undefined
          ? plain
          : paint.fg(part.color, plain)
    room -= visibleWidth(plain)
  }
  return out
}

/**
 * The panel column itself: it paints whatever rows the source reports for the width
 * the layout engine hands it. Rows are cut to the column and padded back out to it, so
 * the column reads as one block instead of ragged text over the transcript. The theme
 * arrives with the host renderer, so it is read through a getter rather than captured.
 */
export function createPanelBody(
  source: PanelRowSource,
  theme: () => PanelTheme | undefined,
  clickable: () => boolean,
  columnBackground?: () => string | undefined,
  /** Columns of air on the left of the column; the host sets it, tests leave it at zero. */
  columnInset?: () => number,
): PanelComponent {
  return {
    render(width: number): string[] {
      const inset = columnInset?.() ?? 0
      const inner = Math.max(0, width - inset)
      const paint = theme()
      const links = clickable()
      const height = process.stdout.rows ?? 0
      const measure = (available: number): PanelRow[] => {
        const rows = source.rows(available)
        const sticky = rows.filter((row) => row.sticky === true)
        const body = rows.filter((row) => row.sticky !== true)
        const padding =
          sticky.length > 0 && height > 0 && body.length + sticky.length < height
            ? Array.from({ length: height - body.length - sticky.length }, () => ({ text: "" }))
            : []
        return [...body, ...padding, ...sticky]
      }
      // The sticky footer is the column's promise: when the body is taller than the screen, drop
      // rows from the top rather than letting the host clip Memory and the product away.
      let rowWidth = inner
      let all = measure(rowWidth)
      // Overflow gets one reserved column on the right, so the scrollbar never covers text.
      if (height > 0 && all.length > height) {
        rowWidth = Math.max(0, inner - 1)
        all = measure(rowWidth)
      }
      const overflowing = height > 0 && all.length > height
      const visible = overflowing ? all.slice(all.length - height) : all
      const thumbHeight = overflowing ? Math.max(1, Math.floor((visible.length * visible.length) / all.length)) : 0
      const thumbTop = visible.length - thumbHeight
      return visible.map((row, index) => {
        // Row text carries strings the panel does not author; this is the column's one paint point.
        const styled =
          row.segments !== undefined
            ? paintSegments(row.segments, rowWidth, paint)
            : row.color === "white"
              ? `\u001b[97m${truncateVisible(sanitizeTerminalText(row.text), rowWidth)}\u001b[0m`
              : row.color === "orange"
                ? `\u001b[38;5;208m${truncateVisible(sanitizeTerminalText(row.text), rowWidth)}\u001b[0m`
              : paint !== undefined && row.color !== undefined
                ? paint.fg(row.color, truncateVisible(sanitizeTerminalText(row.text), rowWidth))
                : truncateVisible(sanitizeTerminalText(row.text), rowWidth)
        const padded = padVisible(styled, rowWidth)
        const scrollbar = overflowing
          ? index >= thumbTop
            ? paint === undefined
              ? "█"
              : paint.fg("accent", "█")
            : paint === undefined
              ? "│"
              : paint.fg("muted", "│")
          : ""
        const lined = `${padded}${scrollbar}`
        const bg = columnBackground?.()
        // Two columns of air on each side: the column's tint stops short of the panel edges so it
        // reads as a card rather than a wall glued to the terminal border.
        const filled = bg === undefined ? lined : `${bg}${lined}\u001b[49m`
        // The link goes on last, over the padding too, so a click anywhere on the row counts.
        return links && row.action !== undefined ? withActionLink(filled, row.action) : filled
      })
    },
    invalidate(): void {
      // Rows are recomputed per frame, so there is no cached state to drop.
    },
  }
}
