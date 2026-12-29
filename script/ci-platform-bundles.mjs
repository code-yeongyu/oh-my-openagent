// Committed generated bundles follow the sources they are built from (#16737, LEAD ruling): a bundle changed together
// with one of its mapped sources selects no OS leg by itself, because those sources are classified on their own paths
// and a freshness check that runs unscoped on every non-web pull request fails a bundle that differs from them. A
// bundle changed without any mapped source, and a generated file no producer here maps, runs every OS.
import { isRegenerableDevArtifact } from "./release-state-paths.mjs"

const generatedPath = /(?:^|\/)(?:dist|install-dist)\/|\.generated\.[^/]+$/
const senpiRuntime = /^packages\/omo-senpi\/plugin\/runtime\//
const senpiTelemetrySchema =
  /^packages\/omo-senpi\/(?:plugin|src\/components\/telemetry)\/telemetry-schema(?:\.omo-cloud)?\.json$/
const anyPackageSource = /^packages\/(?!web\/)[^/]+\/.+\.(?:[cm]?[jt]sx?|json)$/

// The build-node producers bundle an entry across the workspace graph (38 packages form one import cycle), so their
// sources are every workspace package source.
const BUNDLES = [
  {
    bundle: senpiTelemetrySchema,
    producer: "packages/omo-senpi/scripts/telemetry-schema-artifact.ts",
    sources: [
      /^packages\/omo-senpi\/(?:scripts\/telemetry-schema-artifact\.ts$|src\/components\/telemetry\/)/,
      /^script\/telemetry-schema-block\.mjs$/,
    ],
    check: "packages/omo-senpi/scripts/telemetry-schema-artifact.ts --check",
    regenerate: ["bun", "packages/omo-senpi/scripts/telemetry-schema-artifact.ts"],
  },
  {
    bundle: /^packages\/omo-native\/bin\/lib\/(?:omo-sdk|remote-sdk)\.generated\.(?:js|d\.ts)$/,
    producer: "script/build-remote-sdk.ts (+ build-remote-sdk-bundle.ts)",
    sources: [/^script\/build-remote-sdk(?:-bundle)?\.ts$/, anyPackageSource],
    check: "script/build-remote-sdk.test.ts and `build-remote-sdk.ts --check` (test-linux)",
    regenerate: ["bun", "script/build-remote-sdk.ts"],
  },
  {
    bundle: /^packages\/omo-native\/bin\/lib\/service-auth\.generated\.js$/,
    producer: "script/build-service-auth.ts (entry packages/omo-native/launcher-commands.ts)",
    sources: [/^script\/build-service-auth\.ts$/, /^script\/service-auth-release-key\.ts$/, anyPackageSource],
    check: "script/build-service-auth.test.ts (test-linux)",
    regenerate: ["bun", "script/build-service-auth.ts"],
  },
  {
    bundle: /^packages\/omo-native\/bin\/lib\/reflection-lock\.generated\.js$/,
    producer: "script/build-reflection-lock.ts (entry packages/memory-core/src/reflection/reflection-lock-bundle.ts)",
    // The entry's package closure: memory-core and the three packages it imports.
    sources: [
      /^script\/build-reflection-lock\.ts$/,
      /^packages\/(?:memory-core|utils|model-core|omo-config-core)\/.+\.(?:[cm]?[jt]sx?|json)$/,
    ],
    check: "script/build-reflection-lock.test.ts (test-linux)",
    regenerate: ["bun", "script/build-reflection-lock.ts"],
  },
  {
    bundle: /^packages\/omo-native\/bin\/lib\/device-service-diagnostics\.generated\.js$/,
    producer: "script/build-device-service-diagnostics.ts (entry packages/omo-native/device-service-diagnostics.ts)",
    sources: [/^script\/build-device-service-diagnostics\.ts$/, anyPackageSource],
    check: "script/build-device-service-diagnostics.test.ts (test-linux)",
    regenerate: ["bun", "script/build-device-service-diagnostics.ts"],
  },
  {
    bundle: /^packages\/omo-native\/bin\/lib\/brand-logo\.generated\.(?:js|d\.ts)$/,
    producer: "script/build-brand-logo.ts (from .github/assets/omo-icon-light.svg)",
    sources: [/^script\/build-brand-logo\.ts$/, /^\.github\/assets\/omo-icon-light\.svg$/],
    check: "ci.yml senpi-bundle-check: bun run brand-logo:check",
    regenerate: ["bun", "script/build-brand-logo.ts"],
  },
  {
    bundle: /^script\/sdk-parity\/goldens\.json$/,
    producer: "script/sdk-parity/scenario-run.ts (the pinned engine's live scenario outcomes)",
    sources: [/^script\/sdk-parity\//, anyPackageSource],
    check: "sdk-parity.yml: script/sdk-parity/gate-cli.ts",
    regenerate: ["bun", "script/sdk-parity/scenario-run.ts", "--out", "script/sdk-parity/goldens.json"],
  },
  {
    bundle: /^packages\/omo-computer-protocol\/src\/engine-schema\.generated\.ts$/,
    producer: "packages/omo-computer-protocol/scripts/generate-protocol.ts",
    sources: [/^packages\/omo-computer-protocol\//, /^crates\//],
    check: "script/regenerate-generated.ts (generated-artifacts)",
    regenerate: ["bun", "run", "--cwd", "packages/omo-computer-protocol", "generate"],
  },
  {
    bundle: /^packages\/senpi-desktop-protocol\/src\/engine-schema\.generated\.ts$/,
    producer: "packages/senpi-desktop-protocol/scripts/generate-engine-schema.ts",
    sources: [/^packages\/senpi-desktop-protocol\//, /^crates\//],
    check: "script/regenerate-generated.ts (generated-artifacts)",
    regenerate: ["bun", "run", "--cwd", "packages/senpi-desktop-protocol", "generate"],
  },
  {
    bundle: /^packages\/omo-computer-tool\/src\/cursor-(?:look|motion)\.generated\.ts$/,
    producer: "packages/omo-computer-tool/scripts/generate-cursor-tables.ts",
    sources: [/^packages\/omo-computer-tool\/scripts\//, /^crates\/omo-computer-session\//],
    check: "packages/omo-computer-tool/test/cursor-tables.test.ts",
    regenerate: ["bun", "run", "--cwd", "packages/omo-computer-tool", "generate"],
  },
  {
    bundle: /^packages\/omo-computer-prelude\/src\/generated\/kernel-source\.ts$/,
    producer: "packages/omo-computer-prelude/scripts/generate-kernel-source.ts",
    sources: [/^packages\/omo-computer-prelude\//],
    check: "packages/omo-computer-prelude/test/kernel-source.test.ts",
    regenerate: ["bun", "run", "--cwd", "packages/omo-computer-prelude", "generate"],
  },
  {
    bundle: /^packages\/omo-senpi\/skills\/computer-use\/SKILL\.md$/,
    producer: "packages/omo-computer-prelude/scripts/generate-skill.ts",
    sources: [/^packages\/omo-computer-prelude\//],
    check: "packages/omo-computer-prelude/test/skill.test.ts",
    regenerate: ["bun", "run", "--cwd", "packages/omo-computer-prelude", "generate:skill"],
  },
  {
    bundle: /^packages\/senpi-desktop-prelude\/src\/assets\.generated\.json$/,
    producer: "packages/senpi-desktop-prelude/scripts/generate-assets.ts",
    sources: [/^packages\/senpi-desktop-prelude\//],
    check: "packages/senpi-desktop-prelude/test/assets-byte-identity.test.ts",
    regenerate: ["bun", "run", "--cwd", "packages/senpi-desktop-prelude", "generate"],
  },
  {
    bundle: /^packages\/omo-senpi\/src\/components\/builtin-mcps\/seed-catalogs\.generated\.json$/,
    producer: "script/refresh-mcp-seed-catalogs.ts (live MCP tools/list capture)",
    sources: [
      /^script\/refresh-mcp-seed-catalogs\.ts$/,
      /^script\/mcp-seed-catalog\.ts$/,
      /^script\/mcp-seed-catalog-live\.ts$/,
    ],
    check: "script/check-mcp-seed-catalogs.ts in publish.yml release-metadata",
    unreproducible:
      "a live MCP tools/list capture from the context7 and grep_app servers; refresh with bun script/refresh-mcp-seed-catalogs.ts",
  },
  {
    bundle: /^packages\/omo-opencode\/src\/generated\/model-capabilities\.generated\.json$/,
    producer: "script/build-model-capabilities.ts (models.dev snapshot)",
    sources: [/^script\/build-model-capabilities\.ts$/],
    check: "packages/model-core/src/model-capabilities-snapshot-schema.test.ts (#16749)",
    unreproducible: "a network snapshot of models.dev; its shape test owns it (#16749)",
  },
]

/** Every producer, for script/regenerate-generated.ts: the paths it writes and how to run it. */
export const GENERATED_PRODUCERS = BUNDLES.map(({ bundle, producer, regenerate, unreproducible }) => ({
  name: producer,
  outputs: [bundle],
  regenerate,
  unreproducible,
}))

/**
 * The producer of a tracked path: null when the path is not generated, undefined when it is generated but no
 * producer maps it.
 */
export function generatedProducer(path) {
  if (isRegenerableDevArtifact(path)) return null
  const producer = GENERATED_PRODUCERS.find(({ outputs }) => outputs.some((output) => output.test(path)))
  if (producer !== undefined) return producer
  return isGeneratedPath(path) ? undefined : null
}

function isGeneratedPath(path) {
  return generatedPath.test(path) || senpiTelemetrySchema.test(path)
}

function isSourceOf(entry, path) {
  if (isGeneratedPath(path) || isRegenerableDevArtifact(path)) return false
  return entry.sources.some((pattern) => pattern.test(path))
}

/**
 * `follows` for build-only output or a bundle with a mapped source change, `orphan` for a bundle without one, and
 * `unmapped` for generated or shipped runtime paths that need conservative platform coverage.
 */
export function bundleVerdict(path, changedPaths) {
  // The dev tracking gate rejects additions of build-only outputs. Their cutover deletions do not select an OS.
  if (isRegenerableDevArtifact(path)) return "follows"
  // The remaining runtime includes the authored DAG SDK. Keep both platforms without claiming a generator owns it.
  if (senpiRuntime.test(path)) return "unmapped"
  if (!isGeneratedPath(path)) return undefined
  const entry = BUNDLES.find(({ bundle }) => bundle.test(path))
  if (entry === undefined) return "unmapped"
  return changedPaths.some((other) => isSourceOf(entry, other)) ? "follows" : "orphan"
}
