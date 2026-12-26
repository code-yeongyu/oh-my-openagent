# mcp-stdio-core - JSON-RPC stdio Framing and Dispatch (Core)

JSON-RPC 2.0 over stdio for `lsp-core`, `lsp-daemon`, `ast-grep-mcp` and `git-bash-mcp`: `src/transport.ts` reads and writes messages, `src/server.ts` runs the request loop, `src/responses.ts` builds responses, and `src/record.ts` holds the `isPlainRecord` guard.

## Rules

- Keep zero dependencies and import nothing from the workspace. This package is the floor of the layering.
- Relative imports use the `.js` suffix.
- Two framing modes are detected per message: newline-delimited, and `Content-Length` headers. The response uses the mode of its request.
- A handler returns `undefined` to send nothing. `onHandlerError` receives handler exceptions; without it they end the server. `parseErrorResponse` customizes the reply to invalid JSON.
- `idleTimeoutMs` defaults to 10 minutes and ends the server. Pass `0` for a host that does not restart an exited stdio server; `lsp-core`, `lsp-daemon` and `git-bash-mcp` do.
- `parentWatchdog` is opt-in and ends the server when the parent process dies. A process that must outlive its parent, such as the LSP daemon itself, must not pass it. Its liveness probe must never throw.
- Idle and watchdog timers are `unref()`ed, so they never keep the process alive.
- Output writes are awaited. A closed output (`EPIPE`, `ERR_STREAM_DESTROYED`, `ERR_STREAM_WRITE_AFTER_END`) is logged as `output_error` and stops the loop; any other write error propagates.
