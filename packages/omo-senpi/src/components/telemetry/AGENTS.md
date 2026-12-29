# telemetry component

Senpi telemetry adapter over `@oh-my-opencode/telemetry-core`. Two products share this directory: the legacy `omo-senpi` daily-active ping (`index.ts`) and the `omo-native` event family (everything `omo-native-*`). Both are anonymous and best-effort, and neither may block or crash the host.

The public contract is `docs/reference/senpi-telemetry.md`. Read it before you change what is sent, to whom, or when.

## Where to look

| Path | Purpose |
|------|---------|
| `omo-native-component.ts` | Composition root: consent cache, capture fan-in, registration order and the native transport boundary. |
| `omo-native-session.ts` | `isOmoNativeTelemetryEnabled` (the one consent gate), `daily_active` and `session_started`. |
| `omo-native-consent.ts` / `omo-native-notice.ts` | The `consent-answer` marker and the first-run question that writes it. |
| `event-schemas.ts` / `*-schema.ts` / `event-schema-constraints.ts` | Event schemas, allowlists and value constraints. |
| `telemetry-artifact.ts` / `telemetry-schema*.json` | Generated schema artifacts that the collector pins. |
| `product-identity.ts` / `model-vocabulary.ts` | Product config, `OMO_NATIVE_SCHEMA_VERSION`, install and session hashing, provider and model masking. |
| `omo-native-*.ts` | One producer per event or event group. |
| `delegation-projection.ts` | The scalar allowlist behind `delegation_completed`. |
| `session-summary-*.ts` | Durable `session_summary` windows, delivery, recovery and purge. |
| `wave-assembler.ts` / `eval-*.ts` / `savings-math.ts` | Tool concurrency measurement behind `parallelism_summary`. |
| `lazy-posthog.ts` / `posthog-runtime.ts` | PostHog transport. Only `posthog-runtime.ts` imports the SDK. |
| `otlp*.ts` / `ingest-key.ts` | Collector transport and its install key. |
| `omo-native-turn-span.ts` | The `omo.turn` span and the traceparent handed to task children. |
| `process-crash-records.ts` / `omo-native-crash.ts` | Crash record parsing. Automatic crash reporting is retired: `captureProcessCrashes` sends nothing, because usage telemetry is not consent to crash reports. |

## Consent

- Nothing is sent unless `isOmoNativeTelemetryEnabled` passes. It requires all of: not an automated run, no env opt-out, the `omo.json` gate, and a recorded `accepted` answer (#14920). A missing, corrupt or newer-version marker means not consented.
- The question is asked once per machine, and only in an interactive TUI session (`mode: "tui"` and `hasUI`). Never ask in an RPC session: its `confirm` is forwarded to a client that cannot answer while the session is opening, which hangs `open_session` (#15213).
- The question must keep naming both destinations, the `DO_NOT_TRACK=1` and `telemetry.enabled: false` opt-outs, and the privacy policy URL.
- CI, test runners and a HOME inside the OS temp directory count as automated and send nothing, unless `OMO_TELEMETRY_ALLOW_AUTOMATION` is set (#10934).
- Env opt-outs live in telemetry-core `env.ts`: `DO_NOT_TRACK`, `OMO_DISABLE_TELEMETRY`, `OMO_DISABLE_POSTHOG` and `OMO_SENPI_DISABLE_POSTHOG` (`1|true|yes`), `OMO_SEND_ANONYMOUS_TELEMETRY` and `OMO_SENPI_SEND_ANONYMOUS_TELEMETRY` (`0|false|no`), and `OTEL_SDK_DISABLED=true`.
- The fan-in checks consent for every event through a read that may be up to `CONSENT_CACHE_MS` (5 s) old. Summary writes, span endings and every network send read it fresh, so an event let through by the cached read is still stopped before it leaves the process. Do not move one of those onto the cached read.
- The read that first sees a withdrawal drains the PostHog queue through the closed gate, so nothing queued before an opt-out is sent after it.
- While consent is off, a session hashes to the `opted-out` sentinel and no salt is created. The sentinel alone does not stop a session that was opted in and then withdrew; the per-event gate does.
- `consent-gate.audit.test.ts` matches every disk, network, process and transport call site here against `consent-gate-reviewed.test-support.ts`. When you add or move one, review its route to the gate and update that table in the same change.
- Versions 5.0.0-beta.6 through 5.1.34 kept sending after a mid-session withdrawal (#10328). The disclosure and erasure offer is worded identically in `docs/reference/senpi-telemetry.md`, the CHANGELOG entry and that issue; keep all three in step.

## Privacy

- Never capture prompt text, file paths, hostnames, raw session ids, or custom provider, model or category names.
- `maskProviderAndModel` is the only place that decides what a provider or model exports as. A provider survives only when it is in `KNOWN_PROVIDERS`; a model id survives when it is in `ALL_KNOWN_MODEL_IDS`, whichever provider routed it. Everything else becomes `custom`.
- Changing that boundary means changing `docs/reference/senpi-telemetry.md` in the same commit.
- Session ids are sha256 hashes over a machine-local salt. The distinct id is the sha256 of a random install id. Derive no identifier from the hostname or any machine or user attribute.
- Every native message must pass telemetry-core's `captureEvent` validation. `forwardValidatedCapture` is the only call that hands one to the transport.
- PostHog keys come from `POSTHOG_API_KEY` or the write-only defaults in `product-identity.ts` and telemetry-core. Do not copy key literals elsewhere.

## Registration order

`session_shutdown` handlers run in registration order, and the session component's handler closes the transport. Register the turn-span shutdown, `parallelism_summary`, `kibitzer_summary` and the session summary before it, or their final events reach a closed client.

Only `daily_active` and `session_started` may set `state.sessionHash`. A resumed task row carries its owner's hash and must not redirect the live session's events.

## Session summary

State lives under `<state>/session-summary/`: window files, `pending/<window id>.json`, and `owners/<pid>.json`.

- Publish in this order: write the pending event, advance the sequence, send, then delete the pending file on a 2xx answer. A permanent rejection also deletes it and counts in `dropped_events`; any other failure keeps it for a retry under the same uuid.
- Every write is a temporary file renamed over its target, and every hand-over between processes is a rename claim.
- An owner is dead only on proof: `ESRCH` for its pid, another boot id, or a different process start time. Anything ambiguous counts as alive, because adopting a live owner's window sends it twice while waiting only delays it.
- A pair of `summary_epoch` and `summary_seq` never repeats. Start a new epoch for any window that this process does not simply continue.
- Every record carries its writer's consent mark, cwd and config selection. Send or resume it only when it is marked `enabled` and consent re-read for that scope is still on (#11198).
- An opted-out start purges the queue. Only the persisted setting may delete another session's records; an env opt-out belongs to its own process and deletes nothing that others queued.
- The recorder, its storage and the publisher ship in the `extensions/omo-telemetry-recovery.js` sidecar and load on a session's first turn, recovery or shutdown. The purge that runs at startup stays in the entry bundle and uses `node:fs` only.
- `session-summary-legacy-rollups.ts` removes the old `<state>/rollups/` directory whatever the consent. It must never delete what a link points to: unlink a `rollups` link itself, and before every removal check again that the path is still the same directory (device and inode).

## Transports

- Captures never await a transport. The PostHog import and the collector start each hold the newest 256 events and report overflow.
- `posthog-runtime.ts` ships as `extensions/omo-telemetry-posthog.js`. Import the SDK-free `telemetry-core/injected` entry everywhere else.
- While the collector leg is live or starting, its answer acknowledges `session_summary`. Only a null load turns the leg off for the process.
- A transient key registration failure keeps collector records spooled and retries with backoff; a settled refusal stops the leg.

## Delegation and spans

- Terminal task edges arrive through the process-shared ledger in `../task/terminal-observers.ts`. Subscribe at register and unsubscribe at shutdown, or each session switch adds an observer that writes to a dead client.
- `delegation_completed` hashes `record.parent_session_id`, the session that owns the task, and dedupes on `(task_seq, run_epoch)`.
- Process-mode task children run this component and report with `session_role: "child"`, so their tokens are not counted against the root. A child turn must never produce a parent's delegation or turn event.
- In-process children load no extensions and emit nothing. The throwaway session that warms a task host registers no telemetry.
- Turn-span state is per registration, never per component, because one extension instance can serve several sessions with overlapping turns.
- A terminal observer that throws must never affect the task store or the task.
- A turn's traceparent is published only while that turn is open, so a later launch never carries a stale trace id.
- A span is exported when it ends, so every ending needs the fresh consent read. After a withdrawal, drop the span unended.

## Changing an event

1. Edit the schema in `event-schemas.ts` or its `*-schema.ts`. Give every string a closed vocabulary or a constraint, and bucket unbounded numbers.
2. Run `bun packages/omo-senpi/scripts/telemetry-schema-artifact.ts` to regenerate the JSON artifacts and the docs schema block. `--check` reports drift.
3. Inject `env`, `now`, `osProvider`, `stateDir` and `transportFactory` in tests. No test may touch the network or the real agent home.

Also keep these:

- Properties outside the declared schema do not ship.
- `parallelism_summary` and `kibitzer_summary` are sent once per session. Do not add per-turn variants.
- Do not add a nudge path, hint or memory excerpt to `kibitzer_summary`.
- Do not fold `mixed` waves into `non_eval`, and do not clamp negative savings; both would hide measurement anomalies.
- Do not count eval-internal calls as top-level waves or infer nested concurrency from summed durations. The producer event has no interval graph.
- Report failures through the diagnostics callback or the logger. Never throw, never show them to the user, never log a raw session id, and never widen a timeout so that telemetry can delay `session_start`.

```bash
bun test packages/omo-senpi/src/components/telemetry
```
