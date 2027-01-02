# device-service component

Makes sure this device's OmO device service is installed and connected when an interactive omo session starts, and keeps the engine's agent directory registered with it (#12051, #12379). `index.ts` is the hook in the entry bundle; everything else loads from the `#omo-device-service-runtime` sidecar (`runtime.ts`).

`skipsDeviceService` turns both parts off under `CI` and in task children (`OMO_SENPI_TASK_RPC_CHILD=1`, team members included). `device_service.enabled: false` turns both off as well. Nothing here writes the service's attach setting; `omo remote control on|off` is the user's own opt-out.

## Bootstrap (`runtime.ts`, `runner.ts`)

- It runs only for a `tui` session with a UI, in an engine started by an omo launcher (an absolute `OMO_BIN`). Check `mode`: RPC mode binds a real UI context, so `hasUI` alone is not enough.
- It runs once per process. The latch lives on `globalThis` under `Symbol.for("omo.device-service.bootstrap")`, so every copy of the sidecar shares it.
- The work runs in its own process, `$OMO_BIN __device-service-bootstrap --json`, unref'd and with a ten-minute deadline, so it never holds the session start or shares the engine's event loop.
- The last stdout line is the report. A stop becomes one warning, except `signed_out` and `store_unavailable`, which stay silent because without a keyring nothing proves that anyone signed in. `not_published` leaves only a debug line (#12656).

## Agent-directory registrant (`registrant-start.ts`)

- One per process, in every `tui` or `rpc` engine, without the bootstrap's `OMO_BIN` and UI conditions. It starts first and never waits for the bootstrap.
- The operator daemon registers at extension load, before any session exists, so a daemon the service cold-starts has an endpoint (#13037). It takes the agent directory from `SENPI_RPC_HOST_DAEMON_DIR` when that names a registry.
- Run it inside `processScope`, the `AsyncResource` captured at the top level of `index.ts`. Senpi's per-session handle ledger would otherwise own its socket, watcher and timers and close them with the session. Do not move that capture into the sidecar, which inherits the ledger context of the session that imports it.
- Connection, retry and re-registration logic lives in `startAgentDirRegistrant` in `packages/device-service-core`.

## Terms question (`terms-notice.ts`, `terms-dialog.ts`)

- Asked only in an attended interactive terminal, once per process, after the first paint. The service decides with `mustAsk`; a failed or slow check is silent.
- The summary is the service's text, cleaned by `terminalText` and bounded. Never put Terms wording in the code.
- It opens only when the composer holds the keyboard and the editor is empty and idle, so it never replaces a selector.
- A move counts only after `QUIET_MS` since the first paint and since the key before it. Enter confirms only a choice already painted. Every other key keeps Later.
- Only Accept sends a PUT, with the version shown. The PUT has its own timeout and is not cut off by a session switch.
