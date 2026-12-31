import { describe, expect, test } from "bun:test"

import { panelTodosFromBranch } from "./todos"

const custom = (tasks: readonly { content: string; status: string }[]) => ({
	type: "custom",
	customType: "senpi.todo-state",
	data: { phases: [{ name: "Tasks", tasks }] },
})

const toolResult = (tasks: readonly { content: string; status: string }[]) => ({
	type: "message",
	message: { role: "toolResult", toolName: "todo", details: { phases: [{ name: "Tasks", tasks }] } },
})

describe("panel todos", () => {
	describe("#given the engine's todo-state entry", () => {
		describe("#when the branch is read", () => {
			test("#then every task is kept with its status and the summary counts the done ones", () => {
				const summary = panelTodosFromBranch([
					custom([
						{ content: "wire the panel", status: "completed" },
						{ content: "add the test", status: "in_progress" },
						{ content: "ship", status: "pending" },
					]),
				])

				expect(summary.total).toBe(3)
				expect(summary.done).toBe(1)
				expect(summary.active).toBe("add the test")
				expect(summary.next).toBe("ship")
				expect(summary.items[0]).toEqual({ content: "wire the panel", status: "completed" })
			})

			test("#then a later entry replaces the earlier list instead of appending to it", () => {
				const summary = panelTodosFromBranch([
					custom([{ content: "old", status: "pending" }]),
					custom([{ content: "new", status: "pending" }]),
				])

				expect(summary.items.map((item) => item.content)).toEqual(["new"])
			})

			test("#then a todo tool result is read the same way", () => {
				const summary = panelTodosFromBranch([toolResult([{ content: "from a result", status: "pending" }])])

				expect(summary.items.map((item) => item.content)).toEqual(["from a result"])
			})

			test("#then the legacy cancelled status reads as abandoned", () => {
				const summary = panelTodosFromBranch([custom([{ content: "dropped", status: "cancelled" }])])

				expect(summary.items[0]?.status).toBe("abandoned")
			})
		})
	})

	describe("#given entries that carry no usable list", () => {
		describe("#when the branch is read", () => {
			test("#then it answers an empty summary instead of throwing", () => {
				for (const branch of [
					undefined,
					null,
					"nope",
					[],
					[{ type: "custom", customType: "other", data: {} }],
					[custom([{ content: "", status: "pending" }])],
					[{ type: "message", message: { role: "user" } }],
					{ phases: [] },
				]) {
					const summary = panelTodosFromBranch(branch)
					expect(summary.total).toBe(0)
					expect(summary.items).toEqual([])
				}
			})
		})
	})
})
