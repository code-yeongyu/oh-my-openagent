import type { OmoConfig } from "@oh-my-opencode/omo-config-core"

import { PLAN_GATED_AGENT_NAMES, type AgentDefinition } from "../../agents"
import { CATEGORY_CALLER_GUIDANCE } from "../../category"
import { listTaskAgents, listTaskCategories } from "./categories"
import type { TaskCategoryInfo } from "./types"

export const TASK_PROMPT_SNIPPET = "Spawn one child or fan out a batch; use task_send to continue an existing child."

export const TASK_PROMPT_GUIDELINES: readonly string[] = [
  "Spawn children with run_in_background=true.",
  "As a child, finish independent work, then report missing input and unfinished work to your parent instead of asking the user. As a parent, resolve child blockers and continue with task_send when possible. Only the root asks the user.",
  "task_output: one midpoint status or transcript peek. task_cancel ends a child.",
  "Every spawn: task_summary, one line <=80 chars, says WHAT was delegated (the user's UI shows it instead of the prompt).",
]

type DescriptionInput = {
  readonly omoConfig: OmoConfig
  readonly agents: Readonly<Record<string, AgentDefinition>>
}

function renderCategoryList(entries: readonly TaskCategoryInfo[]): string {
  if (entries.length === 0) return "  (none configured)"
  return entries
    .map((entry) => {
      const categoryLine = entry.description ? `  - ${entry.name}: ${entry.description}` : `  - ${entry.name}`
      const callerGuidance = CATEGORY_CALLER_GUIDANCE[entry.name]?.replaceAll("\n", "\n    ")
      return callerGuidance ? `${categoryLine}\n    ${callerGuidance}` : categoryLine
    })
    .join("\n")
}

export function buildTaskToolDescription(input: DescriptionInput): string {
  const categories = listTaskCategories(input.omoConfig)
  const agents = listTaskAgents(input.agents)
  const plainAgents = agents.filter((agent) => !PLAN_GATED_AGENT_NAMES.has(agent.name))
  const gatedAgents = agents.filter((agent) => PLAN_GATED_AGENT_NAMES.has(agent.name))
  const agentNames =
    plainAgents
      .map((agent) => (agent.name === "explore" ? "explore (code, library docs, GitHub)" : agent.name))
      .join(", ") || "none loaded"
  const gatedLine =
    gatedAgents.length === 0
      ? ""
      : `\n  Plan-gated agents (spawnable only after the user explicitly requests the ulw-plan workflow, a .omo/plans/*.md plan artifact was touched in this session, and ulw-execute was never invoked): ${gatedAgents.map((agent) => agent.name).join(", ")}`
  const planReviewerNotice =
    gatedAgents.length === 0
      ? ""
      : "\n  plan-reviewer is one-shot: spawn it, read task_output, optionally task_cancel; task_send is always refused. The harness replaces the plan-reviewer spawn prompt with the canonical plan-review contract (one .omo/plans/*.md path only) - any other prompt content is discarded, so pass the plan path and nothing else."
  // Rules first, catalogue last: Claude Code cuts an MCP tool description at 4096 chars (#14291),
  // so on the Claude subscription path only the head of this text reaches the model.
  return `Spawn one child task or fan out a batch.

Choose exactly one input form:
- Single: prompt
- Batch: tasks (one or more items); top-level target, model, and skills are inherited when an item omits them. An inherited model is rejected when the item's effective target is a category.

Each spawn MUST provide EITHER category OR subagent_type after inheritance. DO NOT provide both.
A subagent_type that names no loaded agent fails with unknown_target; a category name belongs in category, never in subagent_type.

Blank provider padding is normalized automatically; do not add filler values.
load_skills prepends named skills. run_in_background=true returns the task id at once and the child's result arrives later as a message; false blocks this turn until the child finishes.
run_in_background is batch-wide: set it once at the top level. An item-level copy must agree with the top-level value and every other item, or the call fails with invalid_arguments.
name is an optional stable handle. model overrides custom agents ONLY. Builtins use agents.<name>.models in omo.json and reject overrides with agent_with_model.
isolated runs a child in a checkout clone; it defaults to task.isolation.enabled. apply controls merge-back; false retains artifacts only. merge selects patch or branch. Batch items inherit these three options unless overridden. apply and merge require isolation to be enabled.
NEVER combine model with category: a category-routed task always takes its model from omo.json (categories.<name>.models), so passing both fails with invalid_arguments.
task_send continues an existing child; task always spawns.
Prompts MUST be in English.

- subagent_type invokes a loaded agent directly. Available agents: ${agentNames}${gatedLine}${planReviewerNotice}
- category routes to the category worker. Available categories:
${renderCategoryList(categories)}`
}
