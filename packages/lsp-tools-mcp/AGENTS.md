# lsp-tools-mcp - Standalone LSP Tools stdio MCP (MCP layer)

A vendored, Node-targeted shim that serves [`lsp-core`](../lsp-core/AGENTS.md) as a stdio MCP server (bin `omo-lsp`, subcommand `mcp`). All logic lives in `lsp-core`: `src/mcp.ts`, `src/tools.ts`, `src/request-context.ts` and `src/lsp/*.ts` re-export it. Make behavior changes there.

The OpenCode and Codex editions register [`lsp-daemon`](../lsp-daemon/AGENTS.md) as their `lsp` MCP, and the daemon imports `lsp-core` directly. The OpenCode bootstrap in `packages/omo-opencode/src/mcp/lsp.ts` builds this package when neither the daemon's build nor its source can run.

## Rules

- Use npm, vitest and biome here, not Bun, except that the build script bundles with `bun build`. Node >= 20.
- `scripts/ensure-core-links.mjs` prepares the local `lsp-core` links. The build runs it; do not run it by hand.
- Config comes from `.codex/lsp-client.json` in the project and in the home directory. `LSP_TOOLS_MCP_PROJECT_CONFIG` and `LSP_TOOLS_MCP_USER_CONFIG` override the paths.

## Commands

```bash
# from packages/lsp-tools-mcp/
npm ci
npm run check        # tsc, biome format check, build
npm test             # vitest
```

From the root, `bun run build:lsp-tools-mcp` runs `npm ci` and the build.
