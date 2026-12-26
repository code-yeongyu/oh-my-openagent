import { describe, expect, test } from "bun:test"

import { buildTodoRows, type PanelTodoSummary } from "./todos"

const summary = (items: PanelTodoSummary["items"]): PanelTodoSummary => ({
	items,
	total: items.length,
	done: items.filter((item) => item.status === "completed").length,
})

describe("todo rows", () => {
	describe("#given a task list", () => {
		describe("#when the section builds", () => {
			test("#then each task takes one row with its own glyph and colour", () => {
				const rows = buildTodoRows(
					summary([
						{ content: "done one", status: "completed" },
						{ content: "doing one", status: "in_progress" },
						{ content: "later", status: "pending" },
						{ content: "dropped", status: "abandoned" },
					]),
					60,
					10,
				)

				expect(rows[0]?.text).toBe("Todo  1/4")
				expect(rows[1]).toEqual({ text: "✓ done one", color: "success" })
				expect(rows[2]).toEqual({ text: "◐ doing one", color: "accent" })
				expect(rows[3]).toEqual({ text: "□ later", color: "muted" })
				expect(rows[4]).toEqual({ text: "✗ dropped", color: "error" })
			})

			test("#then the list is capped and the rest is counted", () => {
				const items = Array.from({ length: 9 }, (_, index) => ({
					content: `task ${index}`,
					status: "pending" as const,
				}))

				const rows = buildTodoRows(summary(items), 60, 6)

				expect(rows).toHaveLength(1 + 6 + 1)
				expect(rows[rows.length - 1]).toEqual({ text: "+3 more", color: "dim" })
			})

			test("#then the row is cut to the width", () => {
				const rows = buildTodoRows(summary([{ content: "a".repeat(40), status: "pending" }]), 10, 6)

				expect(rows[1]?.text.length).toBeLessThanOrEqual(10)
			})
		})
	})

	describe("#given nothing to show", () => {
		describe("#when the section builds", () => {
			test("#then it contributes no heading", () => {
				expect(buildTodoRows(undefined, 60, 6)).toEqual([])
				expect(buildTodoRows(summary([]), 60, 6)).toEqual([])
				expect(buildTodoRows(summary([{ content: "x", status: "pending" }]), 0, 6)).toEqual([])
			})
		})
	})
})
