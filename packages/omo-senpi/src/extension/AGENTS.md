# extension

Composition layer over Senpi's ExtensionAPI: it validates the host surface, registers components in a fixed order, and owns the seams they share.

## Files

| Path | Purpose |
|------|---------|
| `types.ts` | Structural host ports. Keep newer members optional so that older hosts still load. |
| `compose.ts` | `composeOmoSenpiExtension`; see [Composition order](#composition-order). |
| `component-list.ts` | Registration order. `index.ts` injects the eager task component, `bundled-index.ts` a lazy one. |
| `idle-injection-coordinator.ts`, `idle-injection-items.ts`, `deliver-items.ts` | One queue for every notification to the parent session; see [Idle injections](#idle-injections). |
| `startup-deferral.ts` | `ctx.deferStartupWork`: work that must happen, but not before first paint. |
| `settle-observers.ts` | Runs settle handlers per session. A newer settle supersedes the running one, so handlers must be idempotent against durable state. |
| `tool-capture-registry.ts` | Captures omo tool definitions with their `execute` closures, which `pi.getAllTools()` does not return. |
| `senpi-seams.ts` | The list of optional `pi.*` members omo probes. `senpi-seams.test.ts` fails when a guard names an unlisted seam. |
| `sdk-root-provisioning.ts`, `dag-sdk-root-provisioning.ts` | Publish `OMO_DAG_SDK_ROOT`, `OMO_AGENT_TOOLKIT_SDK_ROOT`, `OMO_BUNSHIN_TS_SDK_ROOT` and `OMO_SDK_ROOT`, for existing directories only. |
| `agent-toolkit-sdk.ts`, `omo-sdk.ts`, `thread-sdk.ts` | Entries built to `plugin/runtime/*/sdk.js`. |
| `python-bytecode-cache.ts` | Sends Python bytecode to the user cache, so a skill never writes `__pycache__` into the signed app (#11373). It respects `PYTHONDONTWRITEBYTECODE` and `PYTHONPYCACHEPREFIX` even when empty, and prunes only a prefix omo chose. |
| `disable-env.ts` | `OMO_SENPI_DISABLED=1` acts like `--omo-senpi-disabled`. |
| `herdr-agent-hint.ts` | Removes the launcher's `HERDR_AGENT` hint so child processes do not inherit it. |
| `tool-hook-status.ts` | `reportToolHookStatus` for "(OmO) Checking ..." lines. |

## Composition order

Keep this order in `compose.ts`; later steps rely on earlier ones.

1. Set the Python cache default and publish the SDK roots, even when the host turns out to be incompatible.
2. Check the required capabilities. A missing one logs a warning and disables the extension.
3. Register the global flag and every component flag, then read them.
4. Install tool capture, the idle coordinator and the startup deferral, and warm `pi-tui`. Several components render synchronously, so the warm-up must not depend on any one of them.
5. Register the components. Each failure is caught separately and leaves the others running.
6. Stop tool capture. Senpi loads its builtins afterwards, and capturing those would inject them raw into in-process children.

The coordinator and the startup deferral retire on `session_shutdown`, before Senpi invalidates the old runner.

## Registration order

`component-list.test.ts` checks placement and `session-start-ordering.test.ts` checks startup order. The constraints:

- `config-startup` comes first, so that configuration diagnostics print before other notices.
- `skill-commands` comes before every other component with an `input` handler.
- `native-badge`, `onboarding` and `init-deep-advisor` stay adjacent and in that order.
- `ulw-execute-continuation` comes before `ulw-loop`.
- `task` comes before `thread` and `memory`; `config-watch` comes last.
- Before moving any other component, check what it reads from the ones registered before it.

## Idle injections

- Everything that becomes ready within the 200 ms window is delivered as one steer. Do not send a separate message for a notification.
- A later enqueue under the same key replaces the content, and the replaced one gets the receipt of the entry that survives.
- An accepted injection always gets exactly one of `onFlushed` or `onDeliveryFailed`. A refused one (`enqueue` returned false) gets neither and stays the producer's responsibility: record the failure durably, because a silent success loses a task completion.
- `retire()` hands every queued entry to `onDeliveryFailed` and refuses later ones. That is the only mechanism protecting a reloaded session from a late flush (#7932).
- A passive entry (Kibitzer nudges) rides with others and never causes a flush.

## Eval SDK entries

- `omo-sdk.ts` re-exports `src/components/omo-sdk/`. Every call answers `{ kind: "ok", value }` or `{ kind: "error", error }`. A desktop launch is refused. No token or key may leave the entry, and `account.signIn` gives the user code only to the caller's `onUserCode`.
- `account.devices` is the account service's listing and the only one with `createdAt`, `machineBound` and `syncing`. `devices.list` is the device service's roster.
- The fleet SDK entry is `src/components/remote/bunshin-ts/bunshin-ts-sdk.ts`. Its failures are `BunshinSessionError`s with the thread tools' `{ code, message, next_action }` shape, and relay result codes pass through unchanged. This build bundles no hub transport, so `BUNSHIN_TS_TRANSPORT=hub` fails with `hub_not_bundled`.

## Rules

- Components reach the shared seams only through the injected `ComponentContext`, never through module singletons. Add a new cross-component seam here instead of duplicating it.
- Do not add a static value import of `@code-yeongyu/senpi` to a component. Use the ports in `types.ts`, or a dynamic import where the engine itself is needed. The small `@code-yeongyu/senpi/session-worker-data` subpath is the one existing exception.
- Do not import the task engine eagerly in `bundled-index.ts`; it loads `#omo-task-runtime` on purpose.
- Do not register a component outside `component-list.ts`.
- Never await a dialog such as `ctx.ui.confirm()` inside a `session_start` handler. Session binding waits for that handler, so a client that cannot answer the dialog yet deadlocks. Start the dialog detached.
- While the host lacks `registerRpcRemoteSource`, a `monitor` rpc watch on a `<device>/<session>` target must be refused with `remote_wake_unavailable`, because Senpi would start a watch that never wakes. The refusal must not catch a local path.
- `info` logs are silent unless `OMO_DEBUG` is set, and nothing may log to stdout: a child's stdout is its deliverable (#8564).
