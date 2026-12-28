import type { OmoAgentDef, OmoConfig } from "@oh-my-opencode/omo-config-core"

import { normalizeToolRules } from "./tools"
import type { AgentDefinition } from "./types"

/**
 * Bridge the already-loaded `omo.json` agents (the omo-config-core `OmoAgentDef` shape) onto senpi-task
 * `AgentDefinition`s so `subagent_type` spawns and team membership can address user-defined agents.
 *
 * The two shapes differ structurally: `OmoAgentDef` keys the agent by its record name, uses snake_case
 * (`execution_mode`, `max_depth`, `allowed_subagents`), and expresses tools as a `{ name: boolean }`
 * record; `AgentDefinition` carries an explicit `name`, camelCase keys, and last-match-wins tool rules.
 * This maps each field across, reusing the tool-rule normalizer, and omits any field the source omits.
 *
 * Retained keys and `allowed_subagents` entries are taken verbatim: an agent name means exactly what
 * the user wrote, and `manager/depth-policy.ts` compares against that same id.
 */
export function mapOmoConfigAgents(config: OmoConfig): Readonly<Record<string, AgentDefinition>> {
  const source = config.agents ?? {}
  const agents: Record<string, AgentDefinition> = {}
  for (const [name, def] of Object.entries(source)) {
    // A retired built-in override must not become an unrestricted custom agent on upgrade.
    if (name === "librarian") continue
    agents[name] = toAgentDefinition(name, def)
  }
  return agents
}

function toAgentDefinition(name: string, def: OmoAgentDef): AgentDefinition {
  const tools = normalizeToolRules(def.tools)
  return {
    name,
    ...(def.description === undefined ? {} : { description: def.description }),
    ...(def.prompt === undefined ? {} : { prompt: def.prompt }),
    // A `file://` reference is resolved apart from the config (resolveAgentPromptAppends) and applied by the caller;
    // here it would be appended as literal text.
    ...(def.prompt_append === undefined || def.prompt_append.startsWith("file://")
      ? {}
      : { promptAppend: def.prompt_append }),
    ...(def.model === undefined ? {} : { model: def.model }),
    ...(def.models === undefined ? {} : { models: def.models }),
    ...(def.models_distribution === undefined ? {} : { models_distribution: def.models_distribution }),
    ...(def.variant === undefined ? {} : { variant: def.variant }),
    ...(def.reasoning === undefined && def.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: def.reasoning ?? def.reasoningEffort }),
    ...(def.temperature === undefined ? {} : { temperature: def.temperature }),
    ...(tools === undefined ? {} : { tools }),
    ...(def.rules === undefined ? {} : { rules: def.rules }),
    ...(def.disable === undefined ? {} : { disable: def.disable }),
    ...(def.background === undefined ? {} : { background: def.background }),
    ...(def.execution_mode === undefined ? {} : { executionMode: def.execution_mode }),
    ...(def.allowed_subagents === undefined ? {} : { allowedSubagents: def.allowed_subagents }),
    ...(def.disallowed_tools === undefined ? {} : { disallowedTools: def.disallowed_tools }),
    ...(def.max_depth === undefined ? {} : { maxDepth: def.max_depth }),
    ...(def.max_turns === undefined ? {} : { maxTurns: def.max_turns }),
  }
}
