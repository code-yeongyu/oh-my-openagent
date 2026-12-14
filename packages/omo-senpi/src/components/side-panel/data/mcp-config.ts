import { readFileSync } from "node:fs"
import { join } from "node:path"

import type { PanelMcpServer, PanelMcpTransport } from "../types"

const TRANSPORTS = new Set<string>(["stdio", "http", "sse"])

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined
}

function readJsonIfPresent(path: string): unknown {
	let text: string
	try {
		text = readFileSync(path, "utf8")
	} catch {
		return undefined
	}
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}

/** The trusted mcp.json locations the engine reads, nearest last. */
function configPaths(agentHome: string, cwd: string): readonly string[] {
	return [
		join(agentHome, "mcp.json"),
		join(cwd, ".senpi", "mcp.json"),
		join(cwd, ".pi", "mcp.json"),
		join(cwd, "mcp.json"),
	]
}

function transportOf(config: Record<string, unknown>): PanelMcpTransport {
	const declared = config["type"]
	if (typeof declared === "string" && TRANSPORTS.has(declared)) return declared as PanelMcpTransport
	if (typeof config["command"] === "string") return "stdio"
	if (typeof config["url"] === "string") return "http"
	return "other"
}

/**
 * Every server the trusted `mcp.json` files declare, so the column lists what the user configured
 * even before a tool call connects one. Extension-registered servers come from the host and win on
 * name, because those are the ones this session actually has.
 */
export function loadConfiguredMcpServers(input: {
	readonly agentHome: string
	readonly cwd: string
	readonly registered: readonly PanelMcpServer[]
}): readonly PanelMcpServer[] {
	const merged = new Map<string, PanelMcpServer>()
	for (const path of configPaths(input.agentHome, input.cwd)) {
		const record = asRecord(readJsonIfPresent(path))
		const servers = asRecord(record?.["mcpServers"]) ?? asRecord(record?.["servers"])
		if (servers === undefined) continue
		for (const [name, value] of Object.entries(servers)) {
			const config = asRecord(value)
			if (config === undefined || merged.has(name)) continue
			const lifecycle = typeof config["lifecycle"] === "string" ? config["lifecycle"] : undefined
			merged.set(name, {
				name,
				transport: transportOf(config),
				enabled: config["enabled"] !== false,
				...(lifecycle === undefined ? {} : { lifecycle }),
			})
		}
	}
	for (const server of input.registered) merged.set(server.name, server)
	return [...merged.values()].sort((left, right) => left.name.localeCompare(right.name))
}
