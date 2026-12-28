# lsp-daemon - Shared Per-User LSP Daemon

One LSP process per user that Codex, OpenCode and Senpi sessions share over an authenticated unix socket (a named pipe on Windows). Sessions run a thin stdio MCP proxy or call the client directly. [`lsp-core`](../lsp-core/AGENTS.md) supplies the LSP manager and the MCP request handler; this package adds only the daemon, proxy and transport. It is a vendored npm package for Node >= 20, built with `npm` and tested with vitest.

## KEY FILES

| File | Role |
|------|------|
| `cli.ts` | Bin `omo-lsp-daemon`. `mcp` (default) runs the proxy; `daemon` runs the server |
| `proxy.ts` | `runMcpStdioProxy()`: forwards `tools/call` to the daemon and answers other MCP requests locally; startup watchdog + aborts on stdin close |
| `daemon-server.ts` | `startDaemonServer()`: `net.createServer` on the socket, owns the LSP manager, idle auto-shutdown, pid/endpoint files, SIGTERM/SIGINT cleanup |
| `daemon-client.ts` | `callToolViaDaemon()` and its `callDiagnosticsViaDaemon()` / `callFormatViaDaemon()` wrappers: connect to socket, send tool call, await response; honors `AbortSignal`, sends `$/cancelRequest` on abort/timeout |
| `daemon-lease.ts` | `holdDaemonLease()`: the one unref'd `omo/attach` connection each process using the daemon holds for its lifetime (see Lifetime) |
| `ensure-daemon.ts` | `ensureDaemonRunning()`: probe, spawn a detached daemon, poll until reachable; an `AbortSignal` cancels pending startup, and a failed spawn is not retried for 5 s |
| `request-routing.ts` | `handleDaemonMessage()`: strips `_context` (cwd/env) from args, runs request inside that `RequestContext` |
| `runtime-contract.ts` | Exact three-variable runtime override contract + typed validation errors |
| `paths.ts` | OMO-owned versioned socket/lock/pid/log path resolution |
| `lock.ts`, `ownership.ts` | The startup lock and ownership record. The spawned server takes the lock, so racing sessions still end with one daemon |
| `ipc-protocol.ts` | Auth token and envelope |
| `version-reap.ts` | Stops stale daemons of older versions after startup |
| `socket-jsonrpc.ts` | Newline-delimited JSON-RPC framing over the socket |

## NOTES

- **Startup watchdog:** the proxy exits if no MCP request arrives within `startupTimeoutMs` (default `DEFAULT_STARTUP_TIMEOUT_MS` = 10 s). The first handler invocation clears the watchdog; on expiry it destroys stdin and writes a `[lsp-daemon]` diagnostic to stderr, then swallows the resulting `ERR_STREAM_PREMATURE_CLOSE`.
- **Cancellation lifecycle:** the proxy owns an `AbortController` aborted on stdin `end`/`close`. That signal threads through `callToolViaDaemon` into `ensureDaemonAvailable` (rejects `DaemonRequestCancelledError`) and `sendToolCall`, which sends a `$/cancelRequest` (auth envelope + request id) to the daemon and rejects. `callToolViaDaemon` makes up to three attempts with a short backoff. It never retries a cancelled request, a request already written to the socket, or `rename`, so an edit cannot apply twice; a rejected auth token is re-read once.
- **QA smoke scripts:** `scripts/qa/cancellation-smoke.mjs` drives one deterministic socket-to-LSP cancellation end-to-end; `scripts/qa/commit-barrier-smoke.mjs` proves an aborted `textDocument/rename` emits `$/cancelRequest` before any workspace edit applies (an abort mid-apply still commits exactly one edit, reported as a late abort). Both take the repo root as `argv[2]` and are wired into the codex-qa/opencode-qa `lsp-e2e.sh` drivers.
- **Per-request context threading:** the client injects `_context` (cwd, config paths, capabilities) into each `tools/call`, and the daemon rejects a call without it. The daemon runs that request inside `runWithRequestContext` so one shared process correctly serves many working directories.
- **No start for unclaimed files:** `callToolViaDaemon("diagnostics")` for a file whose extension no configured or builtin server claims returns lsp-core's `unclaimedFileDiagnostics` answer (the `not_configured` result the daemon itself would give) without ensuring the daemon, so a session that only writes such files (senpi replays an eval cell's written files as `write` results) never leaves a daemon behind.
- **Lifetime (#15470):** `callToolViaDaemon`'s default ensure takes this process's lease after the daemon is reachable: one connection per process and daemon that sends `omo/attach` and is then unref'd, so it never keeps the process alive. The daemon ends (language servers disposed, metadata removed) the moment the last leased connection closes, which the OS does on any process exit, SIGKILL included. Concurrent engines share it; a lease refused because the daemon is ending makes the client start a fresh one once. Callers that inject their own `ensure` take no lease.
- **Idle shutdown:** a daemon that never saw a lease self-exits after 30 min (`DEFAULT_IDLE_SHUTDOWN_MS`) once there are no live connections AND `getLspManager().clientCount() === 0`.
- **State root:** `$OMO_LSP_DAEMON_DIR`, which must be absolute or startup fails; otherwise `lsp-daemon/` under `$OMO_HOME`, or under `~/.omo` when that is unset. Every runtime is isolated under `v<version>`.
- **Runtime overrides are paired:** `$OMO_LSP_DAEMON_CLI` and `$OMO_LSP_DAEMON_VERSION` must be both absent or both present. A singleton pair fails before path creation or spawn. Explicit CLI paths must be absolute existing regular files; versions must match `[A-Za-z0-9][A-Za-z0-9._+-]{0,127}`.
- **Socket path:** Unix uses `<version-dir>/daemon.sock` and keeps the short hashed `tmpdir()` fallback when the natural path reaches 100 characters. Windows binds the pipe digest to the canonical version directory plus the current user discriminator; request authentication remains the security boundary.
- **OpenCode bootstrap:** `packages/omo-opencode/src/mcp/lsp.ts` resolves the package's `./cli` export. Source mode runs the actual `src/cli.ts` with Bun and sets the paired `OMO_LSP_DAEMON_CLI`/`OMO_LSP_DAEMON_VERSION` override to that source CLI plus the package version. The adapter passes the request context through `LSP_TOOLS_MCP_*` variables: the cwd, the project configs `.opencode/lsp.json`, `.omo/lsp.json`, `.omo/lsp-client.json`, then the OpenCode user config and install-decision paths.
- **Legacy cleanup input:** `test/fixtures/legacy-path-vectors.json` freezes the pre-migration natural Unix, hashed Unix, and Windows named-pipe paths for the installer cleanup work. Do not regenerate those paths from the new resolver.
- **Spawn is detached and logs to `daemon.log`.** Keep `BUN_BE_BUN=1` in the child environment: under the compiled omo binary `execPath` is omo itself, and without the variable the spawn would start a billable agent session instead of the daemon (#7914). Every background spawn sets `windowsHide: true`. The launcher preserves `process.execPath` while it exists, falls back to an existing absolute `argv0`, then to `node` on `PATH`. Spawn errors go to the log.
- **Build before use:** `bun run build:lsp-daemon` (`npm ci` + `npm run build`) before anything needing `dist/`. Shipped via the root `package.json` `files` array (`packages/lsp-daemon/{package.json,dist}`).
