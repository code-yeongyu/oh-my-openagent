# desktop-toolkit component

The `omo_desktop_toolkit` request/grant channel for toolkits the desktop app hosts for a thread. `index.ts` registers the tool. Only a session whose context lists `omo_toolkits` loads the `#omo-desktop-toolkit-runtime` sidecar (`runtime.ts`); every other session gets a tool that answers `unavailable`.

## Discovery

- `thread` and `host` offers are discovered after first paint, never inside `session_start`. The first real `before_agent_start` joins that attempt.
- After a failure, retries run in the background and never hold a prompt. `RETRY_GAPS_IN_TURNS` spaces them, and the session stops asking after the third retry.
- A preview pass must not start a grant request.
- A `thread` tool is registered as `desktop_<name>`. Invalid names, non-object schemas and names already registered are skipped.

## Grants and secrets

- Grants are keyed by session id inside the registration closure. Resolve the calling context's session only, and never fall back to the registering session.
- A grant is accepted only for a plain `http://127.0.0.1` endpoint without credentials or a query, plus an absolute token file path.
- The bearer file is read again for every discovery and call.
- Remote errors may echo the bearer, so only fixed diagnostics may cross this boundary.
- `session_shutdown` aborts discovery and clears that session's grants and routes.

## Host tools (#11897)

- The app lists tools whose `_meta["senpi/host-tool"]` names a public callable declared in `host_tool_names`. The bridge never registers those, because Senpi already registers each host tool once.
- A confirmed grant sets the tool's route on `senpi:host-tool-route`, owned by the granting session. Only its owner's shutdown clears a route.
- A lost route clears its owner's grant, so a later turn confirms it again. Cancellation and timeouts propagate and never fall back to the standalone tool.
- `omo.toolkit.executeHostTool` runs the app-side call through the public SDK in the granting session's cwd.

QA: `scripts/qa/desktop-toolkit-rpc-e2e.mjs` plays the desktop against the real RPC host.
