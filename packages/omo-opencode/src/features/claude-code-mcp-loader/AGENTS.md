# src/features/claude-code-mcp-loader/ - `.mcp.json` Loader Re-exports

Every file here re-exports `packages/claude-code-compat-core/src/features/claude-code-mcp-loader/`. Change behavior there. This is the second of three MCP tiers: built-in servers come from [`src/mcp/`](../../mcp/AGENTS.md), and skill-embedded servers from [`skill-mcp-manager`](../skill-mcp-manager/AGENTS.md).

[`mcp-config-handler.ts`](../../plugin-handlers/mcp-config-handler.ts) calls `loadMcpConfigs()` unless `claude_code.mcp` is `false`.

## Loading

Files load in this order, and a later file replaces a server with the same name:

1. `~/.claude.json`
2. `.mcp.json` in the Claude config directory
3. `<cwd>/.mcp.json`
4. `<cwd>/.claude/.mcp.json`

- `disabled: true` in a later file removes a server that an earlier file added.
- A server with `scope: "local"` loads only when the working directory is inside its `projectPath`.
- `type` defaults to `stdio`. `http` and `sse` both become an OpenCode `remote` server.

## Security

- `${VAR}` expands only for a small built-in list of environment variables plus `mcp_env_allowlist`. Any other variable becomes its `:-default` or an empty string, and the block is logged by name.
- `mcp_env_allowlist` comes only from user config, so a cloned project cannot read secrets from the environment. Keep it that way.
- Expansion is plain string replacement. Never evaluate the value in a shell.
