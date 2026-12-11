import { builtinModules } from "node:module"

export const SENPI_LOADER_ALIASES = [
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-tui",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-ai/compat",
  "@earendil-works/pi-ai/oauth",
  "@code-yeongyu/senpi",
  "@code-yeongyu/senpi/session-worker-data",
  "@mariozechner/pi-coding-agent",
  "@mariozechner/pi-agent-core",
  "@mariozechner/pi-tui",
  "@mariozechner/pi-ai",
  "@mariozechner/pi-ai/compat",
  "@mariozechner/pi-ai/oauth",
  "typebox",
  "typebox/compile",
  "typebox/value",
  "@sinclair/typebox",
  "@sinclair/typebox/compile",
  "@sinclair/typebox/value",
]

const builtinModuleNames = builtinModules.filter((moduleName) => !moduleName.startsWith("_")).sort()
const externalSpecifiers = [
  "#omo-desktop-toolkit-runtime",
  "#omo-task-runtime",
  "#omo-computer-use-runtime",
  "#omo-memory-doctor-runtime",
  "#omo-memory-memfs-runtime",
  "#omo-memory-palace-runtime",
  "#omo-device-account-runtime",
  "#omo-memory-commands-runtime",
  // memory-core's lazy dream archive link repair; the plugin manifest maps it to the memory-commands sidecar.
  "#memory-completion-links",
  // memory-core's replay onto a replaced history (#15918); the plugin manifest maps it to the memory-commands sidecar.
  "#memory-rebase-replaced",
  "#omo-session-history-runtime",
  "#omo-recall-store-runtime",
  "#omo-device-service-runtime",
  "#omo-claude-code-runtime",
  // memory-core's lazy <external_projection> renderer; the plugin manifest maps it to the recall-store sidecar.
  "#memory-external-projection",
  "#omo-telemetry-posthog-runtime",
  "#omo-telemetry-otlp-runtime",
  "#omo-memory-sync-runtime",
  "#omo-memory-sync-rpc-runtime",
  "#omo-thread-client-runtime",
  "#omo-thread-session-runtime",
  "#omo-wake-runtime",
  "#omo-telemetry-recovery-runtime",
  // telemetry-core loads its immediate sender through this import; the plugin manifest maps it to the recovery sidecar.
  "#telemetry-immediate-send",
  "#omo-feedback-runtime",
  "#omo-claim-receipt-runtime",
  "#omo-agent-toolkit-sdk",
  "#bunshin-ts",
  ...SENPI_LOADER_ALIASES,
  ...builtinModuleNames,
  ...builtinModuleNames.map((moduleName) => `node:${moduleName}`),
]
const sdkExternalSpecifiers = [...builtinModuleNames, ...builtinModuleNames.map((name) => `node:${name}`)]
// #14204: `omo thread` and `omo daemon` import the thread client with a plain dynamic import, outside any engine, and
// the compiled runtime ships no node_modules, so a bare `typebox` there cannot resolve. The sidecar inlines TypeBox
// instead of leaning on the engine's loader alias. TypeBox 1.x tags schemas with plain `~kind` string keys, so the
// sidecar's copy produces schemas the engine's TypeBox reads as its own.
const TYPEBOX_LOADER_ALIASES = new Set(
  SENPI_LOADER_ALIASES.filter((specifier) => /^(@sinclair\/)?typebox(\/|$)/.test(specifier)),
)
const threadClientExternalSpecifiers = externalSpecifiers.filter((specifier) => !TYPEBOX_LOADER_ALIASES.has(specifier))
const BUILD_SETTINGS = JSON.stringify({
  target: "node",
  format: "esm",
  minifySyntax: true,
  minifyWhitespace: true,
  minifyIdentifiers: false,
  secondaryMinifier: "terser@5.44.0",
  loaderAliases: SENPI_LOADER_ALIASES,
})
// #13155: the externals list carries the running node's builtinModules (node 26 adds node:ffi), and it
// feeds the marker digest, so a byte-identical bundle built under another node read as stale. The digest
// therefore records the builtin family as ONE stable token and digests only the source-derived
// externals, which is what freshness must track.
const NODE_BUILTIN_SET_MARKER = "<node-builtins>"
export function digestSettingsFor(externals, builtinNames) {
  const builtins = new Set(builtinNames)
  const sourceDerived = externals.filter((specifier) => !builtins.has(specifier) && !specifier.startsWith("node:"))
  return JSON.stringify({ settings: BUILD_SETTINGS, externals: [...sourceDerived, NODE_BUILTIN_SET_MARKER] })
}

export { builtinModuleNames, externalSpecifiers, sdkExternalSpecifiers, threadClientExternalSpecifiers }
