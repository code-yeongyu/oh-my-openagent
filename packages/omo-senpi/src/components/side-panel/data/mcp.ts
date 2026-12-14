import { asArray, asRecord, isRecord, nonEmptyString } from "../guards"
import type { PanelMcpServer, PanelMcpTransport } from "../types"

const TRANSPORTS = new Set<string>(["stdio", "http", "sse"])

/** `pi.getMcpServers()` reduced to what the column draws; unknown payloads answer an empty list. */
export function panelMcpServers(value: unknown): readonly PanelMcpServer[] {
	const seen = new Set<string>()
	const servers: PanelMcpServer[] = []
	for (const entry of asArray(value)) {
		if (!isRecord(entry)) continue
		const name = nonEmptyString(entry["name"])
		if (name === undefined || seen.has(name)) continue
		seen.add(name)
		const config = asRecord(entry["config"]) ?? {}
		const declared = nonEmptyString(config["type"])
		const transport: PanelMcpTransport =
			declared !== undefined && TRANSPORTS.has(declared) ? (declared as PanelMcpTransport) : "other"
		const lifecycle = nonEmptyString(config["lifecycle"])
		servers.push({
			name,
			transport,
			enabled: config["enabled"] !== false,
			...(lifecycle === undefined ? {} : { lifecycle }),
		})
	}
	return servers.sort((left, right) => left.name.localeCompare(right.name))
}
