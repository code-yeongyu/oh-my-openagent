import { agentToolPolicy } from "./agent-tool-policy"
import type { AgentDefinition } from "./types"
import type { AgentPersona } from "./resolve-agent"

export function agentPersona(name: string, definition: AgentDefinition): AgentPersona {
  const agentExecutionMode = toExecutionMode(definition.executionMode)
  const instructions = composePersonaInstructions(definition)
  return {
    agentType: name,
    ...(instructions !== undefined ? { instructions } : {}),
    ...(definition.rules === false ? { rules: false } : {}),
    ...agentToolPolicy(definition),
    ...(agentExecutionMode !== undefined ? { agentExecutionMode } : {}),
    ...(definition.allowedSubagents !== undefined ? { allowedSubagents: definition.allowedSubagents } : {}),
    ...(definition.maxDepth !== undefined ? { maxDepth: definition.maxDepth } : {}),
  }
}

// OpenCode-edition parity (`mergeAgentConfig` in omo-opencode): the append only lands when a prompt
// exists; with no prompt there is nothing to append to and no instructions are forced.
function composePersonaInstructions(definition: AgentDefinition): string | undefined {
  if (definition.prompt === undefined) return undefined
  return definition.promptAppend ? `${definition.prompt}\n${definition.promptAppend}` : definition.prompt
}

function toExecutionMode(value: string | undefined): AgentPersona["agentExecutionMode"] {
  switch (value) {
    case "in-process":
    case "process":
      return value
    default:
      return undefined
  }
}
