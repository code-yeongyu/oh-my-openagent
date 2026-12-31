import { afterEach, describe, expect, test } from "bun:test"

import { panelDiagnostics } from "./diagnostics"

const KEY = Symbol.for("omo.lsp.diagnostics.snapshot")
const holder = globalThis as unknown as Record<symbol, unknown>

afterEach(() => {
	delete holder[KEY]
})

function install(entries: readonly unknown[]): void {
	holder[KEY] = { entries: new Map(entries.map((entry, index) => [String(index), entry])) }
}

describe("panel diagnostics", () => {
	describe("#given the lsp component's snapshot", () => {
		describe("#when the panel reads it", () => {
			test("#then newest files come first and blocking entries are counted", () => {
				install([
					{ filePath: "/a.ts", text: "old", blocking: false, at: 1 },
					{ filePath: "/b.ts", text: "newer", blocking: true, at: 5 },
				])

				const summary = panelDiagnostics()

				expect(summary?.items.map((item) => item.filePath)).toEqual(["/b.ts", "/a.ts"])
				expect(summary?.files).toBe(2)
				expect(summary?.blocking).toBe(1)
			})

			test("#then malformed entries are ignored instead of breaking the column", () => {
				install([null, 3, { filePath: "/a.ts" }, { filePath: "/ok.ts", text: "x", blocking: "yes", at: 2 }])

				const summary = panelDiagnostics()

				expect(summary?.items).toEqual([{ filePath: "/ok.ts", text: "x", blocking: false, at: 2 }])
			})
		})
	})

	describe("#given no snapshot at all", () => {
		describe("#when the panel reads it", () => {
			test("#then it answers undefined", () => {
				expect(panelDiagnostics()).toBeUndefined()
				holder[KEY] = { entries: "not a map" }
				expect(panelDiagnostics()).toBeUndefined()
				holder[KEY] = { entries: new Map() }
				expect(panelDiagnostics()).toBeUndefined()
			})
		})
	})
})
