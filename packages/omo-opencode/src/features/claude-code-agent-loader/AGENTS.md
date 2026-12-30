# src/features/claude-code-agent-loader/ - Agent Loader Re-exports

Every file here re-exports `packages/claude-code-compat-core/src/features/claude-code-agent-loader/`. Change behavior there. See [`packages/claude-code-compat-core/AGENTS.md`](../../../../claude-code-compat-core/AGENTS.md).

[`agent-source-loader.ts`](../../plugin-handlers/agent-source-loader.ts) calls the loaders while agent config loads:

| Loader | Source |
|--------|--------|
| `loadUserAgents`, `loadProjectAgents` | `agents/` in the Claude config directory, and `<project>/.claude/agents/`. Skipped when `claude_code.agents` is `false`. |
| `loadOpencodeGlobalAgents`, `loadOpencodeProjectAgents` | `agents/` in the OpenCode config directories, and `<project>/.opencode/agents/` |
| `readOpencodeConfigAgents` | Inline agents in `opencode.json` or `opencode.jsonc` |
| `loadAgentDefinitions` | Files named by `agent_definitions` (`.md`, `.json`, `.jsonc`) |

Claude model names such as `sonnet` are mapped to OpenCode model ids. `claude_code.anthropic_provider` changes the provider for the Claude directories and for `agent_definitions` files.
