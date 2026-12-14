import { describe, expect, test } from "bun:test"

import { panelMcpServers } from "./mcp"

describe("panel MCP servers", () => {
	describe("#given the host's registered server list", () => {
		describe("#when the panel maps it", () => {
			test("#then each server keeps its name, transport and lifecycle", () => {
				const mapped = panelMcpServers([
					{ name: "context7", config: { type: "http", lifecycle: "lazy" }, extensionPath: "/a" },
					{ name: "lsp", config: { type: "stdio" }, extensionPath: "/b" },
				])

				expect(mapped).toEqual([
					{ name: "context7", transport: "http", enabled: true, lifecycle: "lazy" },
					{ name: "lsp", transport: "stdio", enabled: true },
				])
			})

			test("#then a server without an explicit enabled flag counts as on, and false counts as off", () => {
				const mapped = panelMcpServers([
					{ name: "on", config: {} },
					{ name: "off", config: { enabled: false } },
				])

				expect(mapped.find((server) => server.name === "on")?.enabled).toBe(true)
				expect(mapped.find((server) => server.name === "off")?.enabled).toBe(false)
			})

			test("#then names are sorted and a duplicate name is kept once", () => {
				const mapped = panelMcpServers([
					{ name: "zeta", config: {} },
					{ name: "alpha", config: {} },
					{ name: "zeta", config: {} },
				])

				expect(mapped.map((server) => server.name)).toEqual(["alpha", "zeta"])
			})

			test("#then an unknown transport reads as other instead of failing the row", () => {
				const mapped = panelMcpServers([
					{ name: "legacy", config: { type: "sse" } },
					{ name: "weird", config: { type: "carrier-pigeon" } },
					{ name: "untyped", config: {} },
				])

				expect(mapped.map((server) => `${server.name}:${server.transport}`)).toEqual([
					"legacy:sse",
					"untyped:other",
					"weird:other",
				])
			})
		})
	})

	describe("#given a payload the host did not shape", () => {
		describe("#when the panel maps it", () => {
			test("#then it answers an empty list rather than throwing", () => {
				expect(panelMcpServers(undefined)).toEqual([])
				expect(panelMcpServers(null)).toEqual([])
				expect(panelMcpServers("nope")).toEqual([])
				expect(panelMcpServers([null, 3, {}, { name: "" }, { name: "ok", config: "not-a-record" }])).toEqual([
					{ name: "ok", transport: "other", enabled: true },
				])
			})
		})
	})
})
