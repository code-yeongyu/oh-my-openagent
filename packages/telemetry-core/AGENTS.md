# telemetry-core

`@oh-my-opencode/telemetry-core` holds the harness-neutral telemetry primitives: opt-out checks, anonymous identity, the once-per-day ping, allowlisted event capture, PostHog delivery and the OTLP collector transport. Each product passes a `TelemetryProductConfig`; do not add product-specific strings here.

Consumers are `packages/omo-opencode/src/shared/posthog*.ts`, `packages/omo-codex/src/telemetry/`, `packages/omo-codex/plugin/components/telemetry/` and `packages/omo-senpi/src/components/telemetry/`. omo-senpi is the only one that uses the OTLP transport.

## Entry points

Several subpaths exist so that a consumer loads only what it needs. Keep the root `*.d.ts` files aligned with them.

| Subpath | Use |
|---------|-----|
| `.` | PostHog path. Must not load OpenTelemetry or protobuf code. |
| `./injected` | The same clients without the PostHog SDK; the caller supplies `transportFactory`. |
| `./posthog-transport`, `./immediate-send` | The SDK-loading parts, for lazily loaded sidecars. |
| `./otlp` | `createOtlpTelemetryTransport`, the only way to start the collector transport. |
| `./otlp-opt-out` | Spool cleanup only, for an adapter whose telemetry is off. |
| `./install-disclosure` | The text installers print. Copies are pinned by `install-disclosure.test.ts`. |

## Privacy rules

- Opt-outs live in `shouldDisableTelemetry` (`src/env.ts`): `DO_NOT_TRACK`, `OMO_DISABLE_TELEMETRY`, `OTEL_SDK_DISABLED=true`, and `<PREFIX>_DISABLE_POSTHOG` or `<PREFIX>_SEND_ANONYMOUS_TELEMETRY=0` for both the product prefix and `OMO`. Any one of them stops every sender.
- Consent is checked again at send time, not only at startup. PostHog flushes go through `createConsentGatedFetch`, and the OTLP sender asks `consent()` before every append and every send.
- When consent is withdrawn, a batch already claimed for sending is deleted unsent.
- A consent callback that throws counts as no consent.
- An id file or any other state is created only after every consent check has passed.
- The daily-active id is a hash of the OS machine id, or of a random install id when no machine id is readable (`src/identity.ts`, #12151). Never derive an identifier from the hostname, user name or home path. Never write the device id or its hash to disk. `OMO_TELEMETRY_DEVICE_ID=off` turns device identity off.
- `$process_person_profile` is always false, and the client never sends `$ip`.
- `createEventTelemetryClient` drops any property that is not on the event's allowlist and reports it as a diagnostic. String values under keys ending in `_text`, `_path` or `_prompt`, and `$` keys other than the four allowed ones, are rejected even when allowlisted. Accepted strings are cut to 64 characters.
- Batching overrides are applied last, so a product config cannot weaken them.

## Delivery

- The daily ping is sent at most once per UTC day per state directory. `claimUtcDay` decides with an exclusive file create, so concurrent launches send one event. Do not replace it with a read and a write.
- A disabled client, or one whose transport fails to start, is a no-op client. Telemetry must never fail its host.
- `captureImmediate` resolves only on a 2xx answer. Test a failure with `TelemetryDeliveryError.isPermanent`, not `instanceof`, because each sidecar bundles its own copy of the class.
- `turn-trace-bridge.ts` shares the current turn's trace context across bundles through a `globalThis` symbol. Keep it free of dependencies.

## OTLP transport (`src/otlp-*.ts`, `src/otel-*.ts`)

Startup and gating:

- `createOtlpTelemetryTransport` checks every opt-out and consent before any OpenTelemetry, protobuf or spool code loads. A disabled run returns null, writes nothing and purges what earlier runs left. Do not export `createOtlpSender` or `createTelemetryProviders`; that would bypass the gate and the per-event allowlist.
- The logger and tracer providers are small in-house ones, because the stock SDK missed the startup budget. Only the context manager and the W3C propagator are registered globally, never a provider.
- `OTEL_EXPORTER_OTLP_*` is ignored. `OMO_TELEMETRY_ENDPOINT` overrides the endpoint.
- Keep the tracer always-on, never parent-based. An inherited unsampled parent would otherwise silently drop spans.
- Spans never record events, links, exception text or status messages.
- `traceparent` is added only to requests for the hosts in `OMO_TRACE_HOSTS` and the transport's own endpoint. Never send it to a model provider.

Spool:

- Each record is appended to disk before anything is queued. The spool is shared by every process of the product.
- Moves that can race (claim, renewal, lease reclaim, sealing a dead owner's file) are renames under an exclusive `<name>.lock`, because a rename alone does not pick one winner on Windows. Re-check the lock's owner token right before the rename, and delete only your own lock.
- Before every attempt the sender renames its claim to a fresh lease. A stalled sender whose batch was reclaimed therefore never sends it twice.
- A failed move must leave one copy under the source name. Pump and timer errors are reported, never thrown.
- The spool is capped by size and age, oldest first. The limits are constants in `otlp-spool-dir.ts`.
- 400, 401 and 413 are never retried. When no ingest key is available yet, the batch stays in the spool for a later flush.
- A batch that used up its attempts ends the pass and pauses the timers' passes, from one minute doubling to 15. An explicit `flush()`, shutdown's included, ignores the pause.

Generated code and pins:

- `src/otlp-proto/` is generated and vendored byte-identical from the collector repository. `SHA256SUMS` is checked by `otlp-fixture.test.ts`. Never edit it by hand.
- The `@opentelemetry/*` and `@bufbuild/protobuf` versions are exact pins. Upgrade them through the collector's conformance fixtures, not through automated dependency updates.

## QA

```sh
bun check --no-script --all -p packages/telemetry-core/tsconfig.json
bun test packages/telemetry-core
```
