// Exact current source inventory. Delete entries when #15976 removes their signatures.
export const POSTHOG_SINK_ALLOWLIST = {
  ".github/workflows/stats.yml": "#15976: Download statistics workflow passes POSTHOG_KEY to script/stats.ts",
  "packages/get-worker/scripts/install.ps1":
    "#15976: Disclosure of the current direct destination; not itself a sender",
  "packages/get-worker/scripts/install.sh": "#15976: Disclosure of the current direct destination; not itself a sender",
  "packages/omo-codex/plugin/components/telemetry/src/posthog.ts": "#15976: Codex plugin shared PostHog client",
  "packages/omo-codex/plugin/components/telemetry/src/product-identity.ts":
    "#15976: Codex plugin default PostHog key/host identity",
  "packages/omo-codex/src/telemetry/posthog.ts": "#15976: Codex CLI/install shared PostHog client",
  "packages/omo-codex/src/telemetry/product-identity.ts": "#15976: Codex CLI default PostHog key/host identity",
  "packages/omo-native/bin/lib/setup-summary.js":
    "#15976: Disclosure of the current direct destination; not itself a sender",
  "packages/omo-opencode/src/shared/posthog.ts": "#15976: OpenCode CLI/plugin shared PostHog client",
  "packages/omo-opencode/src/shared/telemetry-product-identity.ts":
    "#15976: OpenCode default PostHog key/host identity",
  "packages/omo-senpi/scripts/qa/parallelism-eval-e2e.mjs": "#15976: QA batch sender",
  "packages/omo-senpi/scripts/qa/telemetry-attribution-e2e.mjs": "#15976: QA batch sender",
  "packages/omo-senpi/scripts/qa/telemetry-opt-out-env.mjs": "#15976: QA points POSTHOG_HOST at a loopback sink",
  "packages/omo-senpi/src/components/telemetry/index.ts": "#15976: Re-exports the default PostHog key/host",
  "packages/omo-senpi/src/components/telemetry/lazy-posthog.ts": "#15976: Native leg of the dual transport",
  "packages/omo-senpi/src/components/telemetry/omo-native-notice.ts":
    "#15976: Disclosure of the current direct destination; not itself a sender",
  "packages/omo-senpi/src/components/telemetry/posthog-runtime.ts": "#15976: SDK sidecar re-export",
  "packages/omo-senpi/src/components/telemetry/product-identity.ts": "#15976: Native PostHog project identity",
  "packages/telemetry-core/src/constants.ts": "#15976: Default ingest host",
  "packages/telemetry-core/src/destinations.ts": "#15976: Disclosure of the default ingest host",
  "packages/telemetry-core/src/env.ts": "#15976: Reads POSTHOG_API_KEY / POSTHOG_HOST overrides",
  "packages/telemetry-core/src/events.ts": "#15976: Shared transport constructor",
  "packages/telemetry-core/src/injected-client.ts": "#15976: Shared transport constructor",
  "packages/telemetry-core/src/injected-daily-active.ts": "#15976: Shared transport constructor",
  "packages/telemetry-core/src/posthog-client.ts": "#15976: Shared transport re-exports",
  "packages/telemetry-core/src/posthog-immediate-send.ts": "#15976: SDK immediate sender",
  "packages/telemetry-core/src/posthog-transport.ts": "#15976: PostHog SDK construction",
  "packages/telemetry-core/src/record-daily-active.ts": "#15976: Shared transport constructor",
  "packages/telemetry-core/src/types.ts": "#15976: PostHog SDK type import",
  "script/qa/omo-native-telemetry-drive.mjs": "#15976: Local QA batch sender",
}

// No authored read-only PostHog query callers exist today. Future query tooling needs a path review.
export const QUERY_ONLY_ALLOWLIST = {}

// Existing build-extension/build-install and bundle-inputs checks own these generated copies.
// Their authored inputs remain scanned; do not edit the generated output for this source guard.
export const GENERATED_FILES = [
  /^packages\/omo-senpi\/plugin\/extensions\/[^/]+\.js$/,
  /^packages\/omo-codex\/scripts\/install-dist\/install-local\.mjs$/,
  /^packages\/omo-native\/bin\/lib\/omo-sdk\.generated\.js$/,
]
