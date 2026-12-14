import { asArray, asRecord, isRecord, nonEmptyString } from "../guards"
import type { PanelTodo, PanelTodoStatus, PanelTodoSummary } from "../sections/todos"

const TODO_STATE_ENTRY_TYPE = "senpi.todo-state"
const TODO_TOOL_NAMES = new Set(["todo", "todowrite"])

const STATUSES = new Set<string>(["pending", "in_progress", "completed", "abandoned"])

function statusOf(value: unknown): PanelTodoStatus | undefined {
	if (value === "cancelled") return "abandoned"
	return typeof value === "string" && STATUSES.has(value) ? (value as PanelTodoStatus) : undefined
}

function itemsFromPayload(payload: unknown): readonly PanelTodo[] | undefined {
	const record = asRecord(payload)
	const phases = asArray(record?.["phases"])
	if (phases.length === 0) return undefined
	const items: PanelTodo[] = []
	for (const phase of phases) {
		for (const task of asArray(asRecord(phase)?.["tasks"])) {
			const entry = asRecord(task)
			const content = nonEmptyString(entry?.["content"])
			const status = statusOf(entry?.["status"])
			if (content === undefined || status === undefined) continue
			items.push({ content, status })
		}
	}
	return items
}

/**
 * The session's latest todo list, read from branch entries the way the engine stores it:
 * a `senpi.todo-state` custom entry, or a `todo`/`todowrite` tool result. Later entries win.
 */
export function panelTodosFromBranch(entries: unknown): PanelTodoSummary {
	let items: readonly PanelTodo[] = []
	for (const entry of asArray(entries)) {
		if (!isRecord(entry)) continue
		if (entry["type"] === "custom" && entry["customType"] === TODO_STATE_ENTRY_TYPE) {
			items = itemsFromPayload(entry["data"]) ?? []
			continue
		}
		if (entry["type"] !== "message") continue
		const message = asRecord(entry["message"])
		if (message?.["role"] !== "toolResult") continue
		const toolName = nonEmptyString(message["toolName"])
		if (toolName === undefined || !TODO_TOOL_NAMES.has(toolName)) continue
		const parsed = itemsFromPayload(message["details"])
		if (parsed !== undefined) items = parsed
	}
	const done = items.filter((item) => item.status === "completed").length
	const active = items.find((item) => item.status === "in_progress")
	const next = items.find((item) => item.status === "pending")
	return {
		items,
		total: items.length,
		done,
		...(active === undefined ? {} : { active: active.content }),
		...(next === undefined ? {} : { next: next.content }),
	}
}
