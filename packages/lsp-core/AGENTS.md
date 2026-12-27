# lsp-core - Harness-Neutral LSP Engine (Core)

Language server lifecycle, JSON-RPC transport, configuration merging and tool definitions. [`lsp-daemon`](../lsp-daemon/AGENTS.md) and [`lsp-tools-mcp`](../lsp-tools-mcp/AGENTS.md) serve it over MCP; `omo-senpi` also imports it directly for post-edit diagnostics, rendering and the formatter component.

## KEY FILES

| File | Role |
|------|------|
| `src/lsp/manager.ts` | `LspManager`: ref-counted client pool, init timeout, idle reaper, abort signals |
| `src/lsp/client-startup.ts` | `ClientStartups`: starts pooled clients and tracks their waiters; holds the startup lifecycle contract (a waiter's abort detaches it, the last waiter's leaving stops the startup) |
| `src/lsp/client.ts` | `LspClient`: `openFile`, `definition`, `references`, `symbols`, `diagnostics`, `rename` |
| `src/lsp/client-wrapper.ts` | `withLspClient()`: workspace root discovery, retry on dead connection, release |
| `src/lsp/connection.ts` | `LspClientConnection`: `initialize` request with capabilities, settle delay |
| `src/lsp/json-rpc-connection.ts` | Raw JSON-RPC 2.0 framing over stdio |
| `src/lsp/config-loader.ts` | Load the project and user config files named by the request context, merge with builtins |
| `src/lsp/server-definitions.ts` | `BUILTIN_SERVERS`, `LSP_INSTALL_HINTS`, `AUTO_INSTALLABLE_SERVERS` |
| `src/lsp/server-resolution.ts` | `findServerForExtension()`: map extension to installed server; substitutes the resolved absolute binary path into `command[0]` |
| `src/lsp/server-installation.ts` | `resolveServerBinary()`: marker-gated repo-local lookup then PATH, with Windows extension handling; `isServerInstalled()` retained for existing consumers |
| `src/lsp/directory-diagnostics.ts` | `aggregateDiagnosticsForDirectory()`: walk directory, cap files + diagnostics, one client per resolved server group (`directory-server-groups.ts`); `AbortSignal` cancels acquisition and per-file scans |
| `src/lsp/formatters.ts` | Format locations, symbols, diagnostics, rename results, workspace edits |
| `src/lsp/workspace-edit.ts` + `workspace-edit-*.ts` | `applyWorkspaceEdit()` / `applyWorkspaceEditDetailed()`: parse → fingerprint/snapshot → simulate → commit pipeline |
| `src/lsp/workspace-mutation-controller.ts` | Lease/concurrency validation for workspace filesystem mutations |
| `src/lsp/fixtures/` | Test-only LSP servers/probes (workspace-edit server, diagnostics-freshness contract probe) |
| `src/post-edit/orchestration.ts` | Post-edit diagnostics blocks (capped concurrency, not-configured cache) via `./post-edit` subpath |
| `src/missing-dependency-result.ts` | Shared missing-dependency MCP result shape |
| `src/lsp/bun-project-checks.ts` | `bun check`, plus `bun lint` when available, for a TypeScript directory of a Bun project |
| `src/tools/definitions.ts` | `LSP_MCP_TOOLS`: the tool schemas exported to MCP |
| `src/tools/runtime.ts` | `executeLspTool()` + `coerceToolArguments()` dispatch |
| `src/request-context.ts` | `runWithRequestContext()` / `contextCwd()` / `contextEnv()` via `AsyncLocalStorage` |
| `src/mcp.ts` | `handleLspMcpRequest()` + `runMcpStdioServer()`: MCP entry over `mcp-stdio-core` |

## NOTES

- **Tool surface:** `status`, `diagnostics`, `goto_definition`, `find_references`, `symbols`, `prepare_rename`, `rename`, `format` and `install_decision`, pinned by `src/tool-surface.test.ts`. The `lsp_`-prefixed names are aliases: callable, but not listed by `tools/list`.
- **No build:** every export in `package.json` points at source `.ts`.
- **RequestContext seam:** `request-context.ts` uses `AsyncLocalStorage` so the MCP proxy can thread `cwd` and `env` through shared daemon sessions.
- **Config priority:** project files beat the user file, which beats `BUILTIN_SERVERS`. The defaults are `.codex/lsp-client.json` in the project and in the home directory; `LSP_TOOLS_MCP_PROJECT_CONFIG` (a path list) and `LSP_TOOLS_MCP_USER_CONFIG` replace them.
- **Binary resolution:** `resolveServerBinary()` probes a path-shaped command, then marker-gated repo-local bin directories walking up from the request cwd, then `PATH`. A local bin directory is only trusted when a sibling project marker (`package.json`, `pyproject.toml`, `Gemfile`, `go.mod`, ...) proves it belongs to that ecosystem, so an unmarked `node_modules/.bin` is never trusted; the walk stops at a `.git` boundary. Results are cached per process, keyed by working directory and command. Live QA driver: `scripts/qa/local-binary-resolution-e2e.mjs`.
- **Reaper:** `LspManager` reaps clients idle longer than `IDLE_TIMEOUT_MS` (default 5 min) or stuck initializing past `INIT_TIMEOUT_MS` (default 60 s).
- **Workspace-edit safety:** paths are canonicalized, prevalidated, simulated, and lease-guarded before commit; client wrappers reject paths outside the request context (`outside-context-workspace.ts`).
- **Directory diagnostics cancellation:** `aggregateDiagnosticsForDirectory()` accepts an `AbortSignal`; the signal also cancels a cold client acquisition. An aborted scan releases every client it holds and then throws the abort reason; it never returns partial output. An aborted cold start rejects with `AbortError` and leaves `clientCount()` at 0 when it was the only waiter; another caller still waiting on that start keeps it.
