import { loadOmoConfig } from "@oh-my-opencode/omo-config-core"
import {
	BUILTIN_AGENT_DEFAULTS,
	DEFAULT_CATEGORIES,
	loadAgents,
	mapOmoConfigAgents,
} from "@oh-my-opencode/senpi-task"
import { AGENT_FALLBACK_CHAINS } from "@oh-my-opencode/senpi-task/agents-builtin"

import type { PanelConfiguredAgent } from "../sections/agents"

export interface ConfiguredAgentsSource {
	readonly env: Record<string, string | undefined>
	readonly homeDir: string
	readonly projectDir: string
	/** Injected so tests never read the developer's own agent files. */
	readonly loadBuiltins?: () => readonly { readonly name: string; readonly model?: string }[]
	readonly loadConfigAgents?: (
		projectDir: string,
		env: Record<string, string | undefined>,
	) => Readonly<Record<string, { readonly name?: string; readonly model?: string }>>
	readonly loadConfigCategories?: (
		projectDir: string,
		env: Record<string, string | undefined>,
	) => Readonly<Record<string, { readonly model?: string }>>
	readonly loadMarkdownAgents?: (input: {
		readonly env: Record<string, string | undefined>
		readonly homeDir: string
		readonly projectDir: string
	}) => readonly { readonly name: string; readonly model?: string }[]
}

function shortModel(model: string): string {
	const tail = model.split("/").filter(Boolean).pop()
	return tail === undefined || tail === "" ? model : tail
}

function missing(value: string | undefined): boolean {
	return value === undefined || value === ""
}

/**
 * Every agent Native can actually delegate to: the builtin definitions, whatever `omo.json` adds
 * under its root `agents` block (the Native harness reads that block, not `[opencode].agents`),
 * and any markdown agents on disk. Config wins over a builtin of the same name.
 */
export function loadConfiguredAgents(source: ConfiguredAgentsSource): readonly PanelConfiguredAgent[] {
	const builtins =
		source.loadBuiltins ??
		(() =>
			BUILTIN_AGENT_DEFAULTS.map((agent) => {
				// A builtin usually has no literal model: its chain head names the provider it prefers,
				// which is the model a never-run agent would use.
				const chain = AGENT_FALLBACK_CHAINS[agent.name]
				const model = missing(agent.model) ? chain?.[0]?.model : agent.model
				// The column shows the model id's tail: the provider prefix is noise at this width.
				const label = missing(model) ? undefined : shortModel(model!)
				return { name: agent.name, ...(label === undefined ? {} : { model: label }) }
			}))
	const configAgents =
		source.loadConfigAgents ??
		((projectDir: string, env: Record<string, string | undefined>) => {
			try {
				const loaded = loadOmoConfig({ cwd: projectDir, env, harness: "senpi" })
				return mapOmoConfigAgents(loaded.config)
			} catch {
				return {}
			}
		})
	const configCategories =
		source.loadConfigCategories ??
		((projectDir: string, env: Record<string, string | undefined>) => {
			try {
				// Native delegates by its own `[senpi]` categories; the `[opencode]` block belongs to the
				// other edition and carries names Native no longer has (the legacy `deep` split).
				return loadOmoConfig({ cwd: projectDir, env, harness: "senpi" }).config.categories ?? {}
			} catch {
				return {}
			}
		})
	const markdownAgents =
		source.loadMarkdownAgents ??
		((input: { env: Record<string, string | undefined>; homeDir: string; projectDir: string }) => {
			try {
				return Object.values(loadAgents(input).agents).map((agent) => ({
					name: agent.name,
					...(missing(agent.model) ? {} : { model: agent.model }),
				}))
			} catch {
				return []
			}
		})

	const merged = new Map<string, PanelConfiguredAgent>()
	for (const agent of builtins()) {
		if (missing(agent.name)) continue
		merged.set(agent.name, { name: agent.name, ...(missing(agent.model) ? {} : { model: agent.model }) })
	}
	for (const agent of markdownAgents({
		env: source.env,
		homeDir: source.homeDir,
		projectDir: source.projectDir,
	})) {
		if (missing(agent.name)) continue
		const name = agent.name as string
		const existing = merged.get(name)
		merged.set(agent.name, {
			name: agent.name,
			...(missing(agent.model) ? (existing?.model === undefined ? {} : { model: existing.model }) : { model: shortModel(agent.model as string) }),
		})
	}
	for (const agent of Object.values(configAgents(source.projectDir, source.env))) {
		if (missing(agent.name)) continue
		const name = agent.name as string
		const existing = merged.get(name)
		merged.set(name, {
			name,
			// The column shows the model id's tail only: the provider prefix is noise at this width.
			...(missing(agent.model)
				? (existing?.model === undefined ? {} : { model: existing.model })
				: { model: shortModel(agent.model) }),
		})
	}
	const agentNames = new Set(merged.keys())
	// Every category Native can delegate to, not only the ones this config overrides: the panel
	// showed 8 rows where the engine offers 10, because the builtin catalogue was never merged.
	for (const [categoryName, category] of Object.entries(DEFAULT_CATEGORIES)) {
		if (categoryName === "" || agentNames.has(categoryName)) continue
		const model = missing(category.model) ? undefined : shortModel(category.model as string)
		merged.set(categoryName, { name: categoryName, ...(model === undefined ? {} : { model }) })
	}
	for (const [categoryName, category] of Object.entries(configCategories(source.projectDir, source.env))) {
		if (categoryName === "" || agentNames.has(categoryName)) continue
		const existing = merged.get(categoryName)
		const model = missing(category?.model)
			? existing?.model
			: shortModel(category.model as string)
		merged.set(categoryName, { name: categoryName, ...(model === undefined ? {} : { model }) })
	}
	return [...merged.values()].sort((left, right) => left.name.localeCompare(right.name))
}
