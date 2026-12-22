# lsp: Codex LSP hooks and MCP routing

Codex-specific integration only. A `PostToolUse` hook runs diagnostics on edited files, and a `PostCompact` hook resets the per-session cache of file extensions that have no configured server. The LSP engine lives in `packages/lsp-core`, `packages/lsp-daemon` and `packages/lsp-tools-mcp`.

Diagnostics block the edit and are repeated as additional context. Missing-server guidance is context only. Deletes, unsupported extensions, clean files and an unreachable daemon produce no output, and the hook CLI swallows every error so it never adds noise to an edit.

## Key files

| File | Role |
|------|------|
| `src/cli.ts` | Routes `mcp` (the default command) to the daemon CLI; hook subcommands stay local |
| `src/codex-hook.ts` | Request context, daemon diagnostics call, output shaping and size limits |
| `src/mutated-file-paths.ts` | File paths from tool input, including `apply_patch` |
| `src/lsp-session-state.ts` | Per-session cache |
| `src/daemon-cli-path.ts` | Finds the daemon CLI and its version |
| `scripts/build-runtime.mjs` | Builds this component's self-contained bundle and its runtime manifest |

## Constraints

- LSP server processes are owned by `LspManager` in `packages/lsp-core`. Tools acquire clients through `withLspClient(...)` unless they only report static status.
- `lsp_rename` applies workspace edits to files, so callers must run it sequentially.
- Keep `startup_timeout_sec` in `.mcp.json`; it bounds MCP startup. The plugin-root `.mcp.json` is the one Codex loads, so change both.
- Do not add pi-coding-agent or omo adapter source dependencies. This package stays standalone apart from `lsp-core` and the `lsp-daemon` client.
- Test hook and MCP behavior before changing the implementation. Component conventions are in `plugin/AGENTS.md`.

## Commands

- `npm run bootstrap` builds the vendored `lsp-tools-mcp` and `lsp-daemon`; the build, typecheck and check scripts run the same step first.
- `npm test` builds, then runs vitest and the `scripts/*.test.mjs` Node tests.
- `npm run check`
