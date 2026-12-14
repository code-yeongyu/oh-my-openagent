// Committed generated bundles follow the sources they are built from (#16737, LEAD ruling): a bundle changed together
// with one of its mapped sources selects no OS leg by itself, because those sources are classified on their own paths
// and a freshness check that runs unscoped on every non-web pull request fails a bundle that differs from them. A
// bundle changed without any mapped source, and a generated file no producer here maps, runs every OS.
import { readFileSync } from "node:fs"
import { join } from "node:path"

const generatedPath =
  /(?:^|\/)(?:dist|install-dist)\/|\.generated\.[^/]+$|^packages\/omo-senpi\/plugin\/(?:extensions|runtime)\//
const senpiPluginArtifact =
  /^packages\/omo-senpi\/plugin\/(?:extensions|runtime)\/|^packages\/omo-senpi\/plugin\/(?:daemon-launch-spec\.json|scripts\/install\.mjs|telemetry-schema[^/]*\.json)$|^packages\/omo-senpi\/bundle-inputs\.json$/
const anyPackageSource = /^packages\/(?!web\/)[^/]+\/.+\.(?:[cm]?[jt]sx?|json)$/

// sources: "bundle-inputs" reads packages/omo-senpi/bundle-inputs.json (traced from the bundle recipe); otherwise the
// producer script and the paths its entry reaches. The build-node producers bundle an entry across the workspace
// graph (38 packages form one import cycle), so their sources are every workspace package source.
const BUNDLES = [
  {
    bundle: senpiPluginArtifact,
    producer: "packages/omo-senpi/plugin/scripts/build-extension.mjs, build-install.mjs, bundle-inputs.mjs",
    sources: "bundle-inputs",
    check: "ci.yml senpi-bundle-check: build-extension.mjs --check, build-install.mjs --check, bundle-inputs:check",
  },
  {
    bundle: /^packages\/omo-native\/bin\/lib\/(?:omo-sdk|remote-sdk)\.generated\.(?:js|d\.ts)$/,
    producer: "script/build-remote-sdk.ts (+ build-remote-sdk-bundle.ts)",
    sources: [/^script\/build-remote-sdk(?:-bundle)?\.ts$/, anyPackageSource],
    check: "script/build-remote-sdk.test.ts and `build-remote-sdk.ts --check` (test-linux)",
  },
  {
    bundle: /^packages\/omo-native\/bin\/lib\/service-auth\.generated\.js$/,
    producer: "script/build-service-auth.ts (entry packages/omo-native/launcher-commands.ts)",
    sources: [/^script\/build-service-auth\.ts$/, /^script\/service-auth-release-key\.ts$/, anyPackageSource],
    check: "script/build-service-auth.test.ts (test-linux)",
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
  },
  {
    bundle: /^packages\/omo-native\/bin\/lib\/device-service-diagnostics\.generated\.js$/,
    producer: "script/build-device-service-diagnostics.ts (entry packages/omo-native/device-service-diagnostics.ts)",
    sources: [/^script\/build-device-service-diagnostics\.ts$/, anyPackageSource],
    check: "script/build-device-service-diagnostics.test.ts (test-linux)",
  },
  {
    bundle: /^packages\/omo-native\/bin\/lib\/brand-logo\.generated\.(?:js|d\.ts)$/,
    producer: "script/build-brand-logo.ts (from .github/assets/omo-icon-light.svg)",
    sources: [/^script\/build-brand-logo\.ts$/, /^\.github\/assets\/omo-icon-light\.svg$/],
    check: "ci.yml senpi-bundle-check: bun run brand-logo:check",
  },
  {
    bundle: /^packages\/omo-codex\/scripts\/install-dist\//,
    producer: "script/build-codex-install.ts (from packages/omo-codex/src/install)",
    sources: [/^script\/build-codex-install\.ts$/, /^packages\/omo-codex\/src\/install\//],
    check: "script/codex-install-bundle-freshness.test.ts (test-linux)",
  },
]

function isGeneratedPath(path) {
  return generatedPath.test(path) || senpiPluginArtifact.test(path)
}

let bundleInputs
function readBundleInputs(repoRoot) {
  if (bundleInputs !== undefined) return bundleInputs
  try {
    const parsed = JSON.parse(readFileSync(join(repoRoot, "packages/omo-senpi/bundle-inputs.json"), "utf8"))
    bundleInputs = { files: new Set(parsed.files ?? []), directories: parsed.directories ?? [] }
  } catch {
    bundleInputs = { files: new Set(), directories: [] }
  }
  return bundleInputs
}

function isSourceOf(entry, path, repoRoot) {
  if (isGeneratedPath(path)) return false
  if (entry.sources !== "bundle-inputs") return entry.sources.some((pattern) => pattern.test(path))
  const inputs = readBundleInputs(repoRoot)
  return inputs.files.has(path) || inputs.directories.some((directory) => path.startsWith(`${directory}/`))
}

/**
 * How a generated path is decided: `follows` when a mapped source changed with it, `orphan` when none did, `unmapped`
 * when no producer here maps it, undefined when it is not generated.
 */
export function bundleVerdict(path, changedPaths, repoRoot) {
  if (!isGeneratedPath(path)) return undefined
  const entry = BUNDLES.find(({ bundle }) => bundle.test(path))
  if (entry === undefined) return "unmapped"
  return changedPaths.some((other) => isSourceOf(entry, other, repoRoot)) ? "follows" : "orphan"
}
