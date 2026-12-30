# builtin-mcps

Registers the two remote MCP servers the OpenCode edition injects at runtime (`packages/omo-opencode/src/mcp/index.ts`) so the native Senpi edition reaches the same documentation and code-search surfaces:

| Server | Transport | URL | Auth |
|--------|-----------|-----|------|
| `context7` | `http` | `https://mcp.context7.com/mcp` | anonymous; `bearer` via `bearerTokenEnv: CONTEXT7_API_KEY` when that variable holds a real key |
| `grep_app` | `http` | `https://mcp.grep.app` | none |

Both are declared `enabled: true`, `lifecycle: "lazy"` and `exposure: "search"`. Nothing connects until a tool call needs it, and the tool schemas stay out of the resident tool list. Keep the search exposure: few sessions use these servers, and their schemas would cost prompt tokens on every request.

Each declaration also carries a `seedCatalog` from `seed-catalogs.generated.json`: the live 200 `tools/list` result of the server, projected to the engine's seed fields (`name`, `description`, `inputSchema`, `outputSchema`, `annotations`; live `title` and `_meta` are refused by the seed schema). The build copies that file beside `omo.js` as `extensions/mcp-seed-catalogs.json`; the bundled extension reads the sidecar, the source tree reads the capture. A missing, unreadable or foreign sidecar (unknown fields or wrong field types, which the engine's seed schema refuses) leaves both servers declared without `seedCatalog` and logs one warning. The engine serves these tools from the seed with zero connections at launch, prewarm and session open, and connects on the first tool call. Refresh by hand with `bun script/refresh-mcp-seed-catalogs.ts` (one round per server, no API key, never a future `fetchedAt`); `bun script/check-mcp-seed-catalogs.ts` is the release drift check.

## Rules

- Senpi's MCP schema is `type: "http"` (not OpenCode's `"remote"`) and expresses auth as `auth: "bearer" | "oauth" | false`. Never put a literal token in `headers`: senpi resolves `bearerTokenEnv` at connect time, so the key stays in the environment instead of being copied into config dumps, diagnostics, and logs.
- `CONTEXT7_API_KEY` is normalized exactly like the OpenCode edition (`packages/omo-opencode/src/mcp/context7.ts`): blank values and `<YOUR_API_KEY>` / `your-api-key` / `"Your API Key"` placeholders are treated as absent, because sending a placeholder as a bearer token turns a working anonymous server into an authentication failure.
- No websearch server here. Senpi ships first-class `websearch` and `webfetch` builtins, so an Exa/Tavily MCP would duplicate them.
- The Senpi LSP surface is registered by the `lsp` component as direct tools, not as an MCP.
- The component writes no defaults into `~/.omo/agent/mcp.json`; extension declarations are runtime-only.

## Disabling

Three switches, in precedence order:

1. Any trusted `mcp.json` entry with the same name wins over the extension declaration (senpi's `mergeExtensionMcpServers`). Turn a server off with, in user/global or project `mcp.json`:
   ```json
   { "mcpServers": { "context7": { "enabled": false } } }
   ```
   The same entry shape also lets a user pin their own URL, headers, or tool filters.
2. `--omo-senpi-builtin-mcps-disabled` (the per-component compose flag) drops both declarations.
3. `--omo-senpi-disabled` drops every omo-senpi component.
