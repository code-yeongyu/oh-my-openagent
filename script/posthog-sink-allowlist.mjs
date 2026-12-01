// Exact current source inventory. Delete entries when #15976 removes their signatures.
export const POSTHOG_SINK_ALLOWLIST = {
  "packages/omo-codex/plugin/components/telemetry/src/posthog.ts": "#15976: Codex plugin shared PostHog client",
  "packages/omo-codex/src/telemetry/posthog.ts": "#15976: Codex CLI/install shared PostHog client",
  "packages/omo-native/bin/lib/setup-summary.js":
    "#15976: Disclosure of the current direct destination; not itself a sender",
  "packages/omo-opencode/src/shared/posthog.ts": "#15976: OpenCode CLI/plugin shared PostHog client",
  "packages/omo-senpi/scripts/qa/parallelism-eval-e2e.mjs": "#15976: QA batch sender",
  "packages/omo-senpi/scripts/qa/telemetry-attribution-e2e.mjs": "#15976: QA batch sender",
  "packages/omo-senpi/src/components/telemetry/lazy-posthog.ts": "#15976: Native leg of the dual transport",
  "packages/omo-senpi/src/components/telemetry/omo-native-notice.ts":
    "#15976: Disclosure of the current direct destination; not itself a sender",
  "packages/omo-senpi/src/components/telemetry/posthog-runtime.ts": "#15976: SDK sidecar re-export",
  "packages/omo-senpi/src/components/telemetry/product-identity.ts": "#15976: Native PostHog project identity",
  "packages/telemetry-core/src/constants.ts": "#15976: Default ingest host",
  "packages/telemetry-core/src/events.ts": "#15976: Shared transport constructor",
  "packages/telemetry-core/src/injected-client.ts": "#15976: Shared transport constructor",
  "packages/telemetry-core/src/injected-daily-active.ts": "#15976: Shared transport constructor",
  "packages/telemetry-core/src/posthog-client.ts": "#15976: Shared transport re-exports",
  "packages/telemetry-core/src/posthog-immediate-send.ts": "#15976: SDK immediate sender",
  "packages/telemetry-core/src/posthog-transport.ts": "#15976: PostHog SDK construction",
  "packages/telemetry-core/src/record-daily-active.ts": "#15976: Shared transport constructor",
  "packages/telemetry-core/src/types.ts": "#15976: PostHog SDK type import",
  "script/qa/omo-native-telemetry-drive.mjs": "#15976: Local QA batch sender",
  "script/stats.ts": "#15976: Download statistics /capture/ sender, NOT a query",
}

// No authored read-only PostHog query callers exist today. Future query tooling needs a path review.
export const QUERY_ONLY_ALLOWLIST = {}

// Existing build-extension/build-install and bundle-inputs checks own these generated copies.
// Their authored inputs remain scanned; do not edit the generated output for this source guard.
export const GENERATED_FILES = [
  /^packages\/omo-senpi\/plugin\/extensions\/[^/]+\.js$/,
  // The SDK runtime files and their shared chunks (#15857 split build) are bundles too: a chunk only regroups source whose
  // sinks are listed above by their source path, and its name carries the build stamp, so it is never a stable entry.
  /^packages\/omo-senpi\/plugin\/runtime\/omo-sdk\/[^/]+\.js$/,
  /^packages\/omo-codex\/scripts\/install-dist\/install-local\.mjs$/,
  /^packages\/omo-native\/bin\/lib\/omo-sdk\.generated\.js$/,
]
