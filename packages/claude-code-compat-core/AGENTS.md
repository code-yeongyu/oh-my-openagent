# claude-code-compat-core - Claude Code Compatibility Loaders (Core)

Harness-neutral Core that discovers and translates Claude Code plugins, commands, agents, skills, and MCP configs into structures that harness adapters can consume. `omo-opencode` uses it through thin re-exports under `packages/omo-opencode/src/features/claude-code-*/`; `skills-loader-core` and `mcp-client-core` import it directly.

## LOADERS

| Directory under `src/features/` | What it loads | Key entry |
|-------------|---------------|-----------|
| `claude-code-plugin-loader/` | Claude Code plugins (commands, skills, agents, MCP servers, hooks) | `loader.ts` (`PluginComponentsResult`) |
| `claude-code-mcp-loader/` | `.mcp.json` configs (user/project/local) into OpenCode SDK format | `loader.ts` |
| `claude-code-command-loader/` | Slash commands from markdown files in project and config dirs | `loader.ts` |
| `claude-code-agent-loader/` | Agent definitions from markdown and JSON configs | `loader.ts` |

## NOTES

- **Env allowlist (security):** for untrusted configs the MCP loader expands `${VAR}` only for a small built-in list (`PATH`, `HOME` and similar) plus the variables in the user-only `mcp_env_allowlist`. Project config must never extend that list. See `env-expander.ts` and `configure-allowed-env-vars.ts`.
- **Scope filtering:** a `local` MCP server, and a `project` or `local` plugin, loads only for its own `projectPath`. See `scope-filter.ts` in each loader dir.
- **Plugin discovery:** `discovery.ts` walks Claude Code plugin directories; `plugin-path-resolver.ts`, `install-path-resolver.ts`, and `plugin-manifest.ts` map installed artifacts to loadable structures.
