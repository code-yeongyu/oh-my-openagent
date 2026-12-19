import { describe, expect, test } from "bun:test"

import { buildDiagnosticRows, type PanelDiagnostics } from "./diagnostics"

const diagnostics = (items: PanelDiagnostics["items"]): PanelDiagnostics => ({
	items,
	files: items.length,
	blocking: items.filter((item) => item.blocking).length,
})

describe("diagnostic rows", () => {
	describe("#given diagnostics from the last post-edit run", () => {
		describe("#when the section builds", () => {
			test("#then each file takes one row with its first line and a blocking count", () => {
				const rows = buildDiagnosticRows(
					diagnostics([
						{ filePath: "/srv/app/src/a.ts", text: "a.ts(3,1): error TS1: bad", blocking: true, at: 2 },
						{ filePath: "/srv/app/src/b.ts", text: "b.ts(2,1): warning W1: meh", blocking: false, at: 1 },
					]),
					60,
					4,
				)

				expect(rows[0]?.text).toBe("Diagnostics  2 · 1 blocking")
				expect(rows[1]).toEqual({ text: "a.ts  a.ts(3,1): error TS1: bad", color: "error" })
				expect(rows[2]).toEqual({ text: "b.ts  b.ts(2,1): warning W1: meh", color: "warning" })
			})

			test("#then the list is capped and the rest is counted", () => {
				const items = Array.from({ length: 6 }, (_, index) => ({
					filePath: `/srv/${index}.ts`,
					text: "x",
					blocking: false,
					at: index,
				}))

				const rows = buildDiagnosticRows(diagnostics(items), 60, 4)

				expect(rows).toHaveLength(1 + 4 + 1)
				expect(rows[rows.length - 1]).toEqual({ text: "+2 more", color: "dim" })
			})

			test("#then a row is cut to the width", () => {
				const rows = buildDiagnosticRows(
					diagnostics([{ filePath: "/srv/a.ts", text: "a very long diagnostic line", blocking: true, at: 1 }]),
					12,
					4,
				)

				expect(rows[1]?.text.length).toBeLessThanOrEqual(12)
			})
		})
	})

	describe("#given nothing reported", () => {
		describe("#when the section builds", () => {
			test("#then it contributes no heading", () => {
				expect(buildDiagnosticRows(undefined, 60, 4)).toEqual([])
				expect(buildDiagnosticRows(diagnostics([]), 60, 4)).toEqual([])
				expect(buildDiagnosticRows(diagnostics([{ filePath: "a", text: "x", blocking: false, at: 1 }]), 0, 4)).toEqual(
					[],
				)
			})
		})
	})
})
