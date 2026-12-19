import { truncateVisible } from "../format/truncate"
import type { PanelMcpServer, PanelRow } from "../types"
import { heading } from "./layout"

const ON = "●"
const OFF = "○"

/** MCP servers, one row each: a dot, the name and whether this session has it connected. */
export function buildMcpRows(
	servers: readonly PanelMcpServer[],
	width: number,
	collapsed = false,
): readonly PanelRow[] {
	if (width <= 0 || servers.length === 0) return []
	const connected = servers.filter((server) => server.connected === true || server.enabled).length
	const rows: PanelRow[] = [
		{ ...heading("MCP", `${connected}/${servers.length}`, { expanded: !collapsed }), action: { kind: "section", id: "mcp" } },
	]
	if (collapsed) return rows
	for (const server of servers) {
		const live = server.connected === true || server.enabled
		const state = live ? "Connected" : "Disconnected"
		const label = server.name.replace(/^_+/, "")
		rows.push({
			text: truncateVisible(`${live ? ON : OFF} ${label}  ${state}`, width),
			segments: [
				{ text: `${live ? ON : OFF} `, color: live ? "success" : "error" },
				{ text: label, color: "white" },
				{ text: `  ${state}`, color: "muted" },
			],
		})
	}
	return rows
}
