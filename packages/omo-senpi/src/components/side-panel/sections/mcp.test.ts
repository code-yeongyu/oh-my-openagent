import { describe, expect, test } from "bun:test"

import { buildMcpRows } from "./mcp"

describe("MCP rows", () => {
	describe("#given registered servers", () => {
		describe("#when the section builds at a readable width", () => {
			test("#then the heading counts the enabled ones and each server takes one row", () => {
				const rows = buildMcpRows(
					[
						{ name: "context7", transport: "http", enabled: true, lifecycle: "lazy" },
						{ name: "lsp", transport: "stdio", enabled: true },
						{ name: "offline", transport: "other", enabled: false },
					],
					40,
				)

				expect(rows[0]?.text).toBe("\u25be MCP  2/3")
				expect(rows[1]?.text).toBe("● context7  Connected")
				expect(rows[2]?.text).toBe("● lsp  Connected")
				expect(rows[3]?.text).toBe("○ offline  Disconnected")
			})
		})
	})

	describe("#given nothing to show", () => {
		describe("#when the section builds", () => {
			test("#then it contributes no heading at all", () => {
				expect(buildMcpRows([], 40)).toEqual([])
				expect(buildMcpRows([{ name: "lsp", transport: "stdio", enabled: true }], 0)).toEqual([])
			})
		})
	})

	describe("#given a narrower column than the row", () => {
		describe("#when the section builds", () => {
			test("#then the row is cut to the width", () => {
				const rows = buildMcpRows([{ name: "a-very-long-server-name", transport: "stdio", enabled: true }], 12)

				expect(rows[1]?.text.length).toBeLessThanOrEqual(12)
			})
		})
	})
})

	describe("#given the MCP section", () => {
		const servers = [
			{ name: "_ast_grep", transport: "stdio" as const, enabled: true, connected: true },
			{ name: "context7", transport: "http" as const, enabled: true, connected: true },
		]

		test("#when it is open #then the heading carries the expanded triangle and the toggle action", () => {
			// given
			const rows = buildMcpRows(servers, 60, false)

			// when
			const head = rows[0]

			// then
			expect(head?.text.startsWith("\u25be MCP")).toBe(true)
			expect(head?.action).toEqual({ kind: "section", id: "mcp" })
			expect(rows.length).toBe(3)
		})

		test("#when it is collapsed #then only the heading survives and it points sideways", () => {
			// given
			const rows = buildMcpRows(servers, 60, true)

			// when
			const head = rows[0]

			// then
			expect(rows.length).toBe(1)
			expect(head?.text.startsWith("\u25b8 MCP")).toBe(true)
			expect(head?.action).toEqual({ kind: "section", id: "mcp" })
		})
	})
