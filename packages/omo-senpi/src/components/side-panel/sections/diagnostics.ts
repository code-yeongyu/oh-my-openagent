import { truncateVisible } from "../format/truncate"
import type { PanelRow } from "../types"
import { heading } from "./layout"

export interface PanelDiagnostic {
	readonly filePath: string
	readonly text: string
	readonly blocking: boolean
	readonly at: number
}

export interface PanelDiagnostics {
	readonly items: readonly PanelDiagnostic[]
	readonly files: number
	/** Entries the engine marked blocking (compile errors the edit cannot be accepted with). */
	readonly blocking: number
}

function fileName(path: string): string {
	const parts = path.split(/[\\/]/).filter(Boolean)
	return parts[parts.length - 1] ?? path
}

function firstLine(text: string): string {
	const line = text
		.split("\n")
		.map((entry) => entry.trim())
		.find((entry) => entry !== "")
	return line ?? ""
}

/** The last post-edit diagnostics per file: the file, and the first line the LSP said about it. */
export function buildDiagnosticRows(
	diagnostics: PanelDiagnostics | undefined,
	width: number,
	visibleRows: number,
): readonly PanelRow[] {
	if (width <= 0 || diagnostics === undefined || diagnostics.items.length === 0) return []
	const summary = diagnostics.blocking > 0 ? `${diagnostics.files} · ${diagnostics.blocking} blocking` : String(diagnostics.files)
	const rows: PanelRow[] = [heading("DIAG", summary)]
	const shown = visibleRows > 0 ? diagnostics.items.slice(0, visibleRows) : diagnostics.items
	for (const item of shown) {
		rows.push({
			text: truncateVisible(`${fileName(item.filePath)}  ${firstLine(item.text)}`, width),
			color: item.blocking ? "error" : "warning",
		})
	}
	const remaining = diagnostics.items.length - shown.length
	if (remaining > 0) rows.push({ text: `+${remaining} more`, color: "dim" })
	return rows
}
