# src/features/ - Feature Modules

Each directory is one feature that `src/plugin/` or `src/create-managers.ts` wires in. Several are only re-export paths for a Core package. Keep a re-export path while production code imports it. When only tests import it, delete it and import the Core package in those tests.

## Module map

| Module | Purpose | Implementation |
|--------|---------|----------------|
| [`background-agent`](background-agent/AGENTS.md) | Background task lifecycle, concurrency, parent wakes | Here |
| [`btw-side`](btw-side/AGENTS.md) | Short-lived side conversations in the TUI | Here |
| [`builtin-commands`](builtin-commands/AGENTS.md) | Built-in slash commands | Here |
| [`claude-tasks`](claude-tasks/AGENTS.md) | Task files behind the `task_*` tools | Here |
| [`monitor`](monitor/AGENTS.md) | Watcher processes behind the `monitor_*` tools, off by default | Here |
| [`team-mode`](team-mode/AGENTS.md) | Multi-agent teams, off by default | Runtime and tools here, domain logic in `packages/team-core` |
| [`tmux-subagent`](tmux-subagent/AGENTS.md) | Panes for subagent sessions | Here, on top of `packages/tmux-core` |
| [`tui-sidebar`](tui-sidebar/AGENTS.md) | Sidebar state shared between the plugin and TUI processes | Here |
| `context-injector` | Queues context and injects it through the messages transform | Here |
| `hook-message-injector` | Finds and injects stored messages for hooks | Here |
| `run-continuation-state` | Markers that keep `run` from exiting while work continues | Here |
| `tool-metadata-store` | Tool metadata that survives between tool execution and `tool.execute.after` | Here |
| `task-toast-manager`, `claude-code-session-state` | Task toasts; main and subagent session tracking | Here |
| `native-edition-nudge` | TUI command that suggests OmO Native; its hook is in `src/hooks/native-edition-nudge/` | Here |
| `opengateway-provider` | Adds the OpenGateway provider only when a credential exists, and only fills keys the user left unset | Here; the catalog JSON comes from [`scripts/`](../../scripts/AGENTS.md) |
| [`boulder-state`](boulder-state/AGENTS.md) | Active work plan | `packages/boulder-state` |
| [`claude-code-agent-loader`](claude-code-agent-loader/AGENTS.md), [`claude-code-mcp-loader`](claude-code-mcp-loader/AGENTS.md), `claude-code-command-loader` | Claude Code agents, `.mcp.json` servers and commands | `packages/claude-code-compat-core` |
| [`mcp-oauth`](mcp-oauth/AGENTS.md), [`skill-mcp-manager`](skill-mcp-manager/AGENTS.md) | OAuth and skill-embedded MCP clients | `packages/mcp-client-core` |
| [`opencode-skill-loader`](opencode-skill-loader/AGENTS.md), `opencode-runtime-skills` | Skill discovery and the runtime skill source | `packages/skills-loader-core` |

The built-in skill catalog is not here. It is in [`packages/skills-loader-core/src/features/builtin-skills/`](../../../skills-loader-core/src/features/builtin-skills/AGENTS.md); import it from `@oh-my-opencode/skills-loader-core/builtin-skills`.
