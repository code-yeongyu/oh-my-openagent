import { truncateVisible } from "../format/truncate"
import type { PanelColor, PanelRow } from "../types"
import { heading } from "./layout"

export type PanelTodoStatus = "pending" | "in_progress" | "completed" | "abandoned"

export interface PanelTodo {
	readonly content: string
	readonly status: PanelTodoStatus
}

export interface PanelTodoSummary {
	readonly items: readonly PanelTodo[]
	readonly total: number
	readonly done: number
	/** The task currently in progress, when the list names one. */
	readonly active?: string
	/** The next pending task, when the list has one. */
	readonly next?: string
}

const GLYPH: Record<PanelTodoStatus, string> = {
	pending: "□",
	in_progress: "◐",
	completed: "✓",
	abandoned: "✗",
}

const COLOR: Record<PanelTodoStatus, PanelColor> = {
	pending: "muted",
	in_progress: "accent",
	completed: "success",
	abandoned: "error",
}

/** The task list the session is working through, capped so it cannot push every other block away. */
export function buildTodoRows(
	todos: PanelTodoSummary | undefined,
	width: number,
	visibleRows: number,
): readonly PanelRow[] {
	if (width <= 0 || todos === undefined || todos.items.length === 0) return []
	const rows: PanelRow[] = [heading("TODO", `${todos.done}/${todos.total}`)]
	const shown = visibleRows > 0 ? todos.items.slice(0, visibleRows) : todos.items
	for (const item of shown) {
		rows.push({
			text: truncateVisible(`${GLYPH[item.status]} ${item.content}`, width),
			color: COLOR[item.status],
		})
	}
	const remaining = todos.items.length - shown.length
	if (remaining > 0) rows.push({ text: `+${remaining} more`, color: "dim" })
	return rows
}
