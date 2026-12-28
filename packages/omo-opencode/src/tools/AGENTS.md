# src/tools/ - native OpenCode tools

Each directory exports a `createXXXTool`-style factory, except `interactive-bash/`, which exports a `ToolDefinition`. `src/plugin/tool-registry.ts` assembles them. LSP tools come from the built-in `lsp` MCP server, and structural search comes from the `ast-grep` skill, so neither belongs here.

## Always registered

| Tools | Directory |
|-------|-----------|
| `grep`, `glob` | `grep/`, `glob/` |
| `session_list`, `session_read`, `session_search`, `session_info` | `session-manager/` |
| `background_output`, `background_cancel` | `background-task/` (engine: `src/features/background-agent/`) |
| `task` | `delegate-task/` |
| `call_omo_agent` | `call-omo-agent/` (only the `explore` agent) |
| `skill`, `skill_mcp` | `skill/`, `skill-mcp/` |

## Registered conditionally

| Tools | Condition | Source |
|-------|-----------|--------|
| `look_at` | `multimodal-looker` is not in `disabled_agents` | `look-at/` |
| `interactive_bash` | `tmux` is on `PATH`; no config key controls it | `interactive-bash/` |
| `task_create`, `task_get`, `task_list`, `task_update` | `experimental.task_system` | `task/` |
| `monitor_*` | `monitor.enabled` | `monitor/` (engine: `src/features/monitor/`) |
| `edit` | `hashline_edit` | `hashline-edit/`; replaces OpenCode's own `edit` |
| `create_goal`, `update_goal`, `get_goal` | `goal.enabled` | `src/hooks/goal/tools.ts` |
| `team_*` | `team_mode.enabled` | `src/features/team-mode/tools/` |

`task` delegates work to an agent. The `task_*` tools are a separate todo-like task list. `slashcommand/` is not a tool; it discovers the commands that `skill` can run.

## Delegation categories

- The built-in categories are `visual-engineering`, `deep`, `quick`, `unspecified-low` and `unspecified-high`. They are defined in `delegate-task/google-categories.ts` and `delegate-task/openai-categories.ts` and combined in `delegate-task/builtin-categories.ts`. The file names do not indicate the provider.
- Fallback chains are in `packages/model-core/src/category-model-requirements.ts`.
- For the newest model of a family, use `LATEST_MODEL_BY_FAMILY` from `packages/model-core/src/latest-models.ts`. `script/latest-model-ids-audit.test.ts` rejects literal copies.

## Adding a tool

1. Create `src/tools/{name}/` with the factory and export it from `src/tools/index.ts`.
2. Add the factory to `src/plugin/tool-registry-factories.ts`, which is also how tests replace it.
3. Register it in `src/plugin/tool-registry-core-tools.ts` if it is always on, or in `src/plugin/tool-registry-gated-tools.ts` if it is conditional.
4. Decide its place in `LOW_PRIORITY_TOOL_ORDER` in `src/plugin/tool-registry-trimming.ts`. `experimental.max_tools` removes tools from the start of that list first, and unlisted tools last.

`disabled_tools` matches any registered tool name and needs no extra registration.
