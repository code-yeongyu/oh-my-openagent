import { agentToolPolicy } from "./agent-tool-policy"
import type { AgentDefinition } from "./types"
import type { AgentPersona } from "./resolve-agent"

export function agentPersona(name: string, definition: AgentDefinition): AgentPersona {
  const agentExecutionMode = toExecutionMode(definition.executionMode)
  const instructions = [definition.prompt, definition.prompt_append]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n\n")
  return {
    agentType: name,
    ...(instructions.length > 0 ? { instructions } : {}),
    ...agentToolPolicy(definition),
    ...(agentExecutionMode !== undefined ? { agentExecutionMode } : {}),
    ...(definition.allowedSubagents !== undefined ? { allowedSubagents: definition.allowedSubagents } : {}),
    ...(definition.maxDepth !== undefined ? { maxDepth: definition.maxDepth } : {}),
  }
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
