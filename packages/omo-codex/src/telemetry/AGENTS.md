# src/telemetry: installer and CLI half of Codex telemetry

Sends `omo_codex_daily_active` at most once per UTC day per machine. The installer reports `install_completed` from here; the plugin's `SessionStart` hook reports `session_start` from `plugin/components/telemetry/`. Both halves use `packages/telemetry-core` and share one state directory, `~/.local/share/omo-codex/` by default.

## Rules

- Keep the constants in `product-identity.ts` identical to `plugin/components/telemetry/src/product-identity.ts`. A difference splits the event or its deduplication. No test compares the two files; `cross-package-equivalence.test.ts` only checks that the component uses telemetry-core and that its built bundle is self-contained, so it needs a plugin build first.
- Every failure must be silent to the user. Errors go to the local diagnostics file only.
- Never put prompts, file contents, raw hostnames, API keys or identifying data into events. PostHog person profiles stay disabled.
- The distinct id is a hash of the OS machine id, or of the random `install-id` file when no machine id is available. The install hash is sent as well. Only hashes leave the machine, and only after every consent check has passed.
- Opt-outs must keep working: `OMO_CODEX_DISABLE_POSTHOG=1`, `OMO_CODEX_SEND_ANONYMOUS_TELEMETRY=0`, the matching `OMO_*` flags, `OMO_DISABLE_TELEMETRY`, `DO_NOT_TRACK`, `OTEL_SDK_DISABLED=true`, and `telemetry.enabled: false` in the omo config (`config-gate.ts`).
- A new event type needs its own dedup state slot; never remove the existing dedup.
- In tests, use the exported `__set*ForTesting`, `__reset*ForTesting` and `__create*ForTesting` seams instead of monkey-patching.

## Commands

- `bun test packages/omo-codex/src/telemetry`
