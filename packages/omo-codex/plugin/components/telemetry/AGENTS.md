# telemetry: SessionStart daily-active ping

The plugin half of Codex telemetry. Identity, opt-outs and event rules are in `packages/omo-codex/src/telemetry/AGENTS.md`. Component conventions are in `plugin/AGENTS.md`.

- `src/codex-hook.ts`: `runSessionStartHook`, the only hook handler.
- `src/posthog.ts`: client construction, consent checks and capture through `packages/telemetry-core`.
- `src/product-identity.ts`: product constants.

## Constraints

- The CLI must exit 0 with empty stdout for the hook, even when PostHog construction, capture or shutdown throws.
- Hook output must stay empty: no `additionalContext` and no `systemMessage`. This component observes only and must not inject context into the conversation.
- Telemetry must stay deduplicated per day. A new event type needs a new state file slot, not removal of the existing dedup.
- The constants in `src/product-identity.ts` must stay identical to those in `packages/omo-codex/src/telemetry/product-identity.ts`. No test compares them, so change both together.
- A new hook handler must be wired in `hooks/hooks.json`, in an aggregate file under `plugin/hooks/`, and in the `hooks` array of `plugin/.codex-plugin/plugin.json`.
- No new network calls. PostHog is the only allowed sink.
- No new environment variables without updating this component's `README.md` and `docs/legal/privacy-policy.md`.

## Commands

- `npm test`, `npm run check`
- `node dist/cli.js hook session-start < fixture.json` smoke-tests the hook. Set `OMO_CODEX_DISABLE_POSTHOG=1` unless you mean to send an event.
