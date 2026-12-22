# src/mcp/ - Built-in MCP Servers

`createBuiltinMcps()` returns the first of three MCP tiers. The other two are [Claude Code `.mcp.json` servers](../features/claude-code-mcp-loader/AGENTS.md) and [skill-embedded servers](../features/skill-mcp-manager/AGENTS.md). `disabled_mcps` removes any of them by name.

| Name | Type | Endpoint | Environment |
|------|------|----------|-------------|
| `websearch` | remote | Exa by default, Tavily with `websearch.provider: "tavily"` | `EXA_API_KEY` (optional), `TAVILY_API_KEY` (required for Tavily; without it the server is skipped) |
| `context7` | remote | `mcp.context7.com/mcp` | `CONTEXT7_API_KEY` (optional) |
| `grep_app` | remote | `mcp.grep.app` | none |
| `lsp` | local stdio | see below | see below |

To add a server, extend `McpNameSchema` in `types.ts` and `createBuiltinMcps()` in `index.ts`.

## The `lsp` server

`lsp.ts` builds the command; the server is [`packages/lsp-daemon`](../../../lsp-daemon/AGENTS.md) in `mcp` mode, on top of `packages/lsp-tools-mcp`. It searches upward from the module location, so both `src/` and `dist/` layouts work, and takes the first of these:

1. `packages/lsp-daemon/dist/cli.js`
2. `packages/lsp-daemon/src/cli.ts` with Bun, when `packages/lsp-tools-mcp/dist/cli.js` exists
3. A bootstrap script that installs and builds both packages with npm

The entry is always registered unless it is disabled, but `enabled` is `false` when none of the three can run.

- Project config paths, in order: `.opencode/lsp.json`, `.omo/lsp.json`, `.omo/lsp-client.json`.
- User config is `lsp.json` in the OpenCode config directory, and install decisions are in `lsp-install-decisions.json` beside it.
- Source mode sets `OMO_LSP_DAEMON_CLI` and `OMO_LSP_DAEMON_VERSION` together. Set both or neither.
- The dist path goes through the package's public CLI. Do not point the command at other generated daemon files.
