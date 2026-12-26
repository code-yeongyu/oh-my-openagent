import { padVisible, truncateVisible } from "../format/truncate"
import type { PanelRow } from "../types"

/** Width of the label gutter every section shares, so values line up down the column. */
export const LABEL_WIDTH = 8

const TITLE_CASE: Record<string, string> = {
  SESSION: "Session",
  CONTEXT: "Context",
  TOKENS: "Tokens",
  AGENTS: "Agents",
  MEMORY: "Memory",
  FILES: "Files",
  TOOLS: "Tools",
  TODO: "Todo",
  DIAG: "Diagnostics",
  GOAL: "Goal",
  MCP: "MCP",
  LSP: "LSP",
}

/**
 * A section heading: the name, and the one number that summarises it. `collapse` adds the
 * triangle the panel toggles with, pointing down while the block is open.
 */
export function heading(
  name: string,
  summary?: string,
  collapse?: { readonly expanded: boolean },
): PanelRow {
  const label = TITLE_CASE[name] ?? name
  const marker = collapse === undefined ? "" : `${collapse.expanded ? "\u25be" : "\u25b8"} `
  const lead = marker === "" ? [] : [{ text: marker, color: "muted" as const }]
  if (summary === undefined) {
    if (marker === "") return { text: label, color: "orange" }
    return {
      text: `${marker}${label}`,
      segments: [...lead, { text: label, color: "orange" }],
    }
  }
  return {
    text: `${marker}${label}  ${summary}`,
    segments: [...lead, { text: label, color: "orange" }, { text: `  ${summary}`, color: "muted" }],
  }
}

/** A `label  value` line. The label is padded so values form a column. */
export function field(label: string, value: string, color: PanelRow["color"] = "text"): PanelRow {
  const gutter = padVisible(truncateVisible(label, LABEL_WIDTH), LABEL_WIDTH)
  return { text: `${gutter}${value}`, color }
}

/** A blank separator, used between sections rather than inside them. */
export function spacer(): PanelRow {
  return { text: "" }
}

/** Width left for a bar after the label gutter and a trailing value of `tail` characters. */
export function barWidth(width: number, tail: number): number {
  return Math.max(0, width - LABEL_WIDTH - tail)
}
