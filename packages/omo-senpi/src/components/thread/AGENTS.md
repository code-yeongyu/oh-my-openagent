# thread component

Cross-session tools that address peer sessions: terminals, desktop threads, task children and daemon sessions on this device, and sessions on the account's other devices. The family is the `thread_*` tools plus FAP's `harnesses` and `devices`. The senpi host, its supervisor and its lifecycle live in the senpi repository (`packages/coding-agent/src/modes/rpc/`); this directory is a client of it.

User-facing behavior, CLI exit codes and script examples are in `docs/reference/omo-thread.md`. Host lifecycle commands are in `docs/reference/omo-daemon.md`.

## Where things are

| Path | Owns |
|------|------|
| `component.ts` | Registration, the one gateway store of the session, turn and reply bookkeeping, wake start-up. Its options are test seams. |
| `tools.ts`, `metadata.ts` | Thin tool definitions: parse the arguments, then call the session-bound SDK. No operation logic belongs here. |
| `contracts/` | Parameter schemas, field aliases, result types and byte limits. Read the schema for a tool's fields; do not restate it in docs. |
| `sdk-core/` | The operations behind the tools, the omo SDK root and `sdk.ts`. Own AGENTS.md. |
| `address/`, `addressing.ts`, `address-book.ts` | Turning an address into one thread. See `address/AGENTS.md`. |
| `control/` | Create, close, restart, rename, model and reasoning bodies, and tool receipts. Own AGENTS.md. |
| `gateway/` | The send path, the SQLite store, the receiver's drain and store extensions. Own AGENTS.md. |
| `remote/` | Other devices of the account. Own AGENTS.md. The device service port itself is `../remote/port/`. |
| `tools/`, `reader.ts`, `paged-reader.ts` | Listing rows, transcript reads, rendering, extension tools. See `tools/AGENTS.md`. |
| `live-surface*.ts`, `endpoint-registry.ts`, `endpoint-controls.ts`, `attachment-fence.ts` | The RPC client for this device's endpoints. |
| `wake/`, `consumer/` | Starting a session that is not running so it can take a delivery, and taking deliveries from the device service. |
| `worktree/` | `thread_create`'s `worktree` option, here and on another device. |
| `rpc-session/` | `attachRpcSession`: a raw pi-RPC stream to one session on a running host, exported by the shipped thread SDK. |
| `run-alerts/` | Error-streak operator alerts. |
| `prompt-routing.ts` | `PromptRouter`, exported but not wired to any production caller in this package. Losing the host cancels pending prompts with a reason; it must never synthesize an answer. |

## Family rules

- Return every expected failure as data through `threadToolFailure` or `refusal()`, with a code from `errors.ts` and a `next_action` that names the recovery. Do not throw for an expected failure.
- `THREAD_OPERATION_ERROR_CODES` (`operation-errors.ts`) are the codes new code may produce. `THREAD_ERROR_CODES` is wider because peers and stored receipts can carry retired codes; use it only when reading.
- One field names a session: `thread`, in every input, result, error detail and candidate. Routing ids, sockets, session paths and endpoint kinds stay internal. `thread-field.test.ts` scans the schemas and real answers and fails on a violation.
- A thread link is built only by `thread-link.ts` and carries the durable id only, never a path, socket or token. It also escapes the title, which peers can set.
- The tools are eval-only (`THREAD_TOOL_EXPOSURE`): hidden from the direct tool list while an eval tool exists. Guidance text must therefore name the eval form, such as `tool.thread_list()`.
- Family policy lives in the single `THREAD_FAMILY_PROMPT_GUIDELINES` string. Keep policy prose and negated-use sentences out of the per-tool descriptions.
- Bound every read, queue, candidate list and scan. A truncated read returns one payload and an opaque cursor.
- Write durable files atomically, with 0700 directories and 0600 files.
- Do not claim exactly-once delivery. Receipts make a repeat safe within their retention; `idempotency_uncertain` and `delivered_unconfirmed` mean the effect may have landed, so read the thread before sending again. Keep deduplication in the receipt layer instead of adding another one.
- The desktop mirror of host sessions is read-only. Do not send into sessions from it or write desktop data back into the host.
- An unexpected exception's text goes to the local log only (`onUnexpected`), never into a tool answer.

## Endpoints

- `rpc_host` is a multi-session host: the operator socket `rpc.sock`, a `p-*` task host or an `i-*` desktop thread host. A session is addressed by its routing id, and routing ids repeat across hosts, so always call the endpoint that listed the session.
- `tui` is one interactive terminal holding exactly one session, on a `t-<16hex>.sock` socket with a `<socket>.secret` sent before every request. It takes `LEGACY_TUI_COMMANDS` plus whatever its `get_protocol_info` lists; any other command is refused `unsupported` before it is sent. Never send `prompt`, `steer`, `follow_up`, `open_session` or `release_session` to a terminal.
- `endpoint-registry.ts` is a read-only mirror of senpi's on-disk registry. It writes and connects nothing.
- `live-surface.ts` never starts or replaces a host. The tools' live view first runs `ensureHost`, which asks the engine to start the operator host only when nothing serves its socket (`wake/runtime.ts` `processHostEnsure`).
- Do not run the engine's `host status --all` on a tool path. It inspects every process and takes seconds on a busy machine; enumerate from the registry.
- Open a host's unix socket through `authenticateRpcHost`. A host that sends no proof is accepted only when no key record names its endpoint; do not retry an identity refusal unauthenticated. A Windows pipe is reached with its `<socket>.secret` instead.
- Listing requests carry `observe: true`, so that looking does not reset a host's idle window. A request that acts on a session must not carry it.
- On hosts that support it, each session mutation runs inside `attach_session` and `release_attachment` (`attachment-fence.ts`), selected by routing id and durable id.
- A listing's `error_note` is one of the closed `EndpointNote` values. Never put the raw connection error there, because it names local socket paths.
- When no endpoint answers, a live call is `device_unavailable`. A send instead takes the offline view and answers `queued_offline`. The exception is a thread whose claiming host did not answer: that send is refused and nothing is stored (`tools/unknown-send.ts`).

## Session lifecycle

- The component uses one gateway store for its tools and control endpoint. The process-wide wake opens its own store, because a session's shutdown disposes the first one.
- On `session_shutdown`, dispose the control endpoint before the store: senpi's clean exit asks `isSessionReferenced` during that step. Close the remote surface too, or its connection keeps the engine process alive.
- Do not touch the gateway store from an edge every session runs (`agent_end`, `agent_settled`) unless this session has work there, and never hold such an edge on a store call. Other processes share the write lock.
- The reply allowance belongs to a consumed delivery (`noteInput`). It survives a settle and engine-started turns, and ends when a person's message or another delivery starts work after a final answer. A delivery without a string `delivery_id` approves nobody. Input typed over a session's RPC socket is never a delivery and grants no reply.
- The allowance does not check the account itself. It relies on the engine admitting only same-account deliveries, so do not feed it from another source.
- A session opened by `thread_create` applies its initial skills from its own registry (`initial-skills.ts`). The creator checks only the shape of each name, because it cannot know the new session's skill roots or trust.
- Alert settings (`operator_alerts.error_streak`) are read from the user configuration layer only, so a cloned repository cannot choose recipients or the webhook variable. Alerts carry metadata only, and the webhook URL is never logged.

## Waking

- The wake runs in `tui` and `rpc` engines, never in task children or CI, once per agent directory per process, and only on an engine at or above `MIN_WAKE_ENGINE_VERSION`.
- A wake is limited by measured host memory (`wake/memory-headroom.ts`). A missing memory reading does not defer a wake. The required headroom must not go below `WAKE_SESSION_COST_BYTES`, the measured cost of one woken session. A deferred row stays requested and the sweep retries it.
- A retired thread is never woken, and its queued rows are refused. See `control/AGENTS.md`.
- Run the carrier inside the process scope captured at module load by `component.ts`. Otherwise senpi attributes its sockets and timers to the first session and reclaims them when that session ends.

## Bundles

- `omo.js` has a byte budget. The RPC client, resolvers, relay transport, close and create-time code load on first use from the thread client sidecar (`#omo-thread-client-runtime` and `#omo-thread-session-runtime`, both `extensions/omo-thread-client.js` when built), and the wake from `#omo-wake-runtime`. Reach them through the lazy shells (`remote/lazy-ops.ts`, `address/lazy.ts`, `wake/lazy-same-device-wake.ts`), not a static import from the tool side.
- A failed sidecar load is not cached, so the next call loads again. Report it with the fixed `THREAD_CLIENT_UNAVAILABLE` text, because the import error names files.
- A new or renamed sidecar must also be added to the build outputs (`plugin/scripts/build-extension-outputs.mjs`), the required install artifacts (`src/install/plugin-artifacts.ts`) and `src/bundle-purity.test.ts`, all in `packages/omo-senpi/`.
- Each bundle has its own copy of a shared module, so `instanceof` fails across them. `ControlRefusal` is matched through a global symbol for this reason.
- `refusal()` and `guidance()` render from tables held in the client sidecar. A path outside it must await `loadRefusalTexts()` first.

## Checks

From the repository root:

```bash
bun test packages/omo-senpi/src/components/thread
bun test packages/omo-native/test/thread.test.ts packages/omo-native/test/daemon-adopt.test.ts packages/omo-native/test/daemon-status.test.ts packages/omo-native/test/daemon-operations.test.ts
(cd packages/omo-senpi && bun test plugin/scripts/build-extension-runtimes.test.mjs)
THREAD_QA_SENPI_VERSION=<engine under test> bun packages/omo-senpi/scripts/qa/thread-tools/run-all.mjs
bun packages/omo-senpi/scripts/qa/task-14/run-all.mjs
```

- The runtimes test builds its own fixture and imports the built thread SDK under plain node, which proves the store worker sidecar resolves.
- `run-all.mjs` exits 2 without `THREAD_QA_SENPI_VERSION`, unless you pass `--suite legacy`. Its `gateway` suite drives released engines, real terminals and the CLI in a scratch home, never `~/.omo`, and patches a copy of the built plugin, never the checkout. Its `legacy` suite needs `THREAD_QA_SENPI_ROOT` and `THREAD_QA_DESKTOP_ROOT`; a `SKIP` there is not a pass, and a `DEFECT` line is a product defect.
- `--with-mutant` also runs the loop-guard mutant, which must fail. Scenarios run one at a time because each owns its ports, sockets and terminals. Each script's header states what it proves.
- `route-parity.test.ts` and `peer-reply.test.ts` run the same table against this device and another one. A rule that depends on the transport fails one of them.
- `script/address-purity-rules.ts` allows address lookups only in the listed core modules, and `.github/workflows/sdk-parity.yml` gates changes to shipped SDK answers.
