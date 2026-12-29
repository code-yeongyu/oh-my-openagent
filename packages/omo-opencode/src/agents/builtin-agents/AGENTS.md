# src/agents/builtin-agents/ - Conditional Agent Registration

`createBuiltinAgents` in `../builtin-agents.ts` calls these wrappers while agent config loads. Each one decides whether an agent registers, resolves its model, applies overrides and returns an `AgentConfig`. It returns `undefined` when the agent is disabled or its requirements are not met.

| File | Purpose |
|------|---------|
| `sisyphus-agent.ts`, `hephaestus-agent.ts`, `atlas-agent.ts` | `maybeCreate*Config` for the agents that need special handling |
| `general-agents.ts` | Every other agent in `agentSources` except sisyphus-junior, which is assembled in `../../plugin-handlers/agent-config-assembly.ts` |
| `model-resolution.ts` | UI or user model, then the agent's provider fallback chain, then the system default |
| `agent-overrides.ts` | Category expansion, then the user's direct overrides |
| `resolve-file-uri.ts` | `file://` prompt loading |
| `available-skills.ts` | Built-in plus discovered skills, filtered by disabled names and agent |
| `environment-context.ts` | Appends the environment block unless `disableOmoEnv` is set |

## Rules

- Direct override fields win over the category an override names, and the category wins over factory defaults.
- `reasoning` is lowered to OpenCode's `variant` at build time, and it wins over the deprecated `variant` and `reasoningEffort` keys.
- `file://` prompts may resolve only inside the project, `~/.config/opencode`, `~/.config/oh-my-openagent`, the omo home or `~/.opencode`. A rejected path becomes a warning string in the prompt. Keep that containment check.
- Hephaestus is checked for a supported model three times: after resolution, after the category and after the override. An explicit Hephaestus override skips the connected-provider check but not the model check.
