import { compactCost, compactTokens, duration } from "../format/units"
import { truncateVisible } from "../format/truncate"
import type { PanelChild, PanelChildStatus } from "../store"
import type { PanelColor, PanelRow } from "../types"
import { field, heading } from "./layout"

/** An agent the effective configuration defines, whether or not it has ever run. */
export interface PanelConfiguredAgent {
	readonly name: string
	/** The model it would run on, from `model` or the first entry of `models`. */
	readonly model?: string
}

/** The four lights one agent can show; the order is the aggregation priority. */
export type AgentLight = "error" | "running" | "waiting" | "idle"

const LIGHT_OF: Record<PanelChildStatus, AgentLight> = {
	running: "running",
	queued: "waiting",
	resuming: "idle",
	ending: "idle",
	failed: "error",
	cancelled: "error",
	finished: "idle",
}

const GLYPH: Record<AgentLight, string> = {
	running: "●",
	waiting: "◐",
	error: "✖",
	idle: "○",
}

const COLOR: Record<AgentLight, PanelColor> = {
	running: "success",
	waiting: "warning",
	error: "error",
	idle: "muted",
}

const PRIORITY: Record<AgentLight, number> = { error: 0, running: 1, waiting: 2, idle: 3 }

export interface AgentGroup {
	readonly name: string
	readonly light: AgentLight
	/** Tasks this agent has in flight at once; 1 is the ordinary case. */
	readonly concurrency: number
	/** The model the latest task ran on, which is the effective one after any fallback. */
	readonly model?: string
	/** Newest-first tasks, for the expanded card. Empty for a configured agent that never ran. */
	readonly children: readonly PanelChild[]
}

function lightOf(children: readonly PanelChild[]): AgentLight {
	let light: AgentLight = "idle"
	for (const child of children) {
		// A parked child keeps its running status in the engine record; the reason is what
		// says it is no longer live (daemon loss, timeout, a stopped session).
		const candidate = child.parkedReason !== undefined ? "error" : LIGHT_OF[child.status]
		if (PRIORITY[candidate] < PRIORITY[light]) light = candidate
	}
	return light
}

/**
 * One entry per agent name: the highest-priority light wins, concurrent tasks are counted, and
 * configured agents that never ran still get a row (idle, with the model they would use).
 */
export function groupAgents(
	children: readonly PanelChild[],
	configured: readonly PanelConfiguredAgent[] = [],
): readonly AgentGroup[] {
	const byName = new Map<string, PanelChild[]>()
	for (const child of children) {
		// A child is grouped under the agent that ran it; its own name is the task summary.
		const name = child.agent ?? child.name
		const bucket = byName.get(name)
		if (bucket === undefined) byName.set(name, [child])
		else bucket.push(child)
	}
	const groups: AgentGroup[] = []
	for (const [name, tasks] of byName) {
		const ordered = [...tasks].sort((left, right) => right.startedAt - left.startedAt)
		const model = ordered.find((task) => task.model !== undefined)?.model
		groups.push({
			name,
			light: lightOf(tasks),
			concurrency: tasks.filter((task) => task.status === "running" || task.status === "queued").length,
			...(model === undefined ? {} : { model }),
			children: ordered,
		})
	}
	const known = new Set(groups.map((group) => group.name))
	for (const agent of configured) {
		if (known.has(agent.name)) continue
		groups.push({
			name: agent.name,
			light: "idle",
			concurrency: 0,
			...(agent.model === undefined ? {} : { model: agent.model }),
			children: [],
		})
	}
	return groups.sort((left, right) =>
		PRIORITY[left.light] === PRIORITY[right.light]
			? left.name.localeCompare(right.name)
			: PRIORITY[left.light] - PRIORITY[right.light],
	)
}

function countByLight(groups: readonly AgentGroup[]): string {
	return (["running", "waiting", "error", "idle"] as const)
		.map((light) => [light, groups.filter((group) => group.light === light).length] as const)
		.filter(([, count]) => count > 0)
		.map(([light, count]) => `${count} ${light === "error" ? "failed" : light}`)
		.join(" · ")
}

/** The Agents module: one row per agent, light first, model second, concurrency when it matters. */
export function buildAgentRows(
	children: readonly PanelChild[],
	now: number,
	width: number,
	configured: readonly PanelConfiguredAgent[] = [],
): readonly PanelRow[] {
	if (width <= 0) return []
	const groups = groupAgents(children, configured)
	if (groups.length === 0) return []
	const rows: PanelRow[] = [heading("AGENTS", countByLight(groups))]
	for (const group of groups) {
		const model = group.model === undefined ? "" : `  ${group.model}`
		const concurrency = group.concurrency > 1 ? `  ×${group.concurrency}` : ""
		rows.push({
			// "omo-native-code-reviewer" and friends: the product prefix is the same on every one of
			// them, so the column shows what actually differs.
			text: truncateVisible(
				`${GLYPH[group.light]} ${group.name.replace(/^omo-native-/, "")}${model}${concurrency}`,
				width,
			),
			color: COLOR[group.light],
			segments: [
				{ text: `${GLYPH[group.light]} ${group.name.replace(/^omo-native-/, "")}${concurrency}`, color: group.light === "idle" ? "white" : COLOR[group.light] },
				...(model === "" ? [] : [{ text: model, color: "muted" as const }]),
			],
			action: { kind: "agent", id: group.children[0]?.id ?? group.name },
		})
	}
	return rows
}

/**
 * One agent in full, for the viewer a click opens: its status, its model, and every task it ran.
 */
export function buildAgentCardRows(group: AgentGroup, now: number): readonly PanelRow[] {
	const statuses = [...new Set(group.children.map((child) => child.status))]
	const dominant = statuses.length === 0 ? "idle" : statuses.length === 1 ? statuses[0]! : `${group.light}: ${statuses.join(" / ")}`
	const rows: PanelRow[] = [field("status", `${GLYPH[group.light]} ${dominant}`, COLOR[group.light])]
	if (group.model !== undefined) rows.push(field("model", group.model))
	if (group.concurrency > 1) rows.push(field("running", String(group.concurrency)))
	if (group.children.length === 0) {
		rows.push(field("tasks", "none yet", "muted"))
		return rows
	}
	for (const child of group.children) {
		const elapsed = duration((child.finishedAt ?? now) - child.startedAt)
		const status = child.parkedReason === undefined ? child.status : `${child.status} (${child.parkedReason})`
		rows.push(field("task", `${status} ${elapsed} ${child.id}`.trim(), "muted"))
		if (child.category !== undefined) rows.push(field("category", child.category, "muted"))
		if (child.host !== undefined) rows.push(field("runs", child.host, "muted"))
		if (child.activity !== undefined) rows.push(field("doing", child.activity, "muted"))
		if (child.turns !== undefined) rows.push(field("turns", String(child.turns), "muted"))
		if (child.tokens !== undefined) rows.push(field("tokens", compactTokens(child.tokens), "muted"))
		if (child.cost !== undefined) rows.push(field("cost", compactCost(child.cost), "muted"))
	}
	return rows
}
