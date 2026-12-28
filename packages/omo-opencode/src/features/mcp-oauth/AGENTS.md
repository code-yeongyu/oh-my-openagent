# src/features/mcp-oauth/ - MCP OAuth Re-exports

Every non-test file here re-exports `packages/mcp-client-core/src/mcp-oauth/`. Change behavior there. [`packages/mcp-client-core/AGENTS.md`](../../../../mcp-client-core/AGENTS.md) documents discovery, client registration, PKCE, refresh and step-up.

The CLI commands are in `src/cli/mcp-oauth/`:

```bash
bunx oh-my-opencode mcp oauth login <server-name> --server-url <url>
bunx oh-my-opencode mcp oauth logout <server-name> --server-url <url>
bunx oh-my-opencode mcp oauth status [server-name]
```

- Tokens are stored per server URL, one JSON file each, in `mcp-oauth/` in the OpenCode config directory. `logout` therefore needs `--server-url`.
- `logout` deletes the local token only. It does not revoke the token at the server.
- Login refuses an authorization server that does not advertise PKCE S256. Do not add a fallback.
