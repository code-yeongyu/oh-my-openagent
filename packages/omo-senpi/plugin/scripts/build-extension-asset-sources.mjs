import { createRequire } from "node:module"
import { join } from "node:path"

import { extensionBuildPaths } from "./build-extension-locations.mjs"

const { repoRoot } = extensionBuildPaths

// The computer.run QuickJS cell runs in a worker thread, which a bundler cannot inline: its entry ships
// as its own bundle (quickjs-wasi inlined) beside omo-computer-use.js, with the engine's wasm next to it.
// `senpi-desktop-service/src/run/sandbox/quickjs.ts` resolves both names from its own module location.
export const computerRunWorkerEntryPath = join(
  repoRoot,
  "packages",
  "senpi-desktop-service",
  "src",
  "run",
  "sandbox",
  "worker.ts",
)
export const COMPUTER_RUN_WORKER_NAME = "omo-computer-run-worker.mjs"
export const COMPUTER_RUN_WASM_NAME = "quickjs.wasm"
// The wasm the INSTALLED quickjs-wasi ships: the freshness check pins the staged copy to it.
export function computerRunWasmSourcePath() {
  return createRequire(join(repoRoot, "packages", "senpi-desktop-service", "package.json")).resolve(
    `quickjs-wasi/${COMPUTER_RUN_WASM_NAME}`,
  )
}
export const MEMORY_SYNC_WASM_NAME = "loro_wasm_bg.wasm"
// Every file the sync sidecar loads from beside itself; a build test fails on any undeclared asset.
export const MEMORY_SYNC_ASSET_NAMES = [MEMORY_SYNC_WASM_NAME, "CaseFolding.txt"]
// The wasm the INSTALLED Loro package ships: the freshness check pins the committed copy to it, so a Loro
// bump without a rebuild is reported stale instead of shipping an old binary.
export function loroWasmSourcePath() {
  return createRequire(join(repoRoot, "packages", "memory-core", "package.json")).resolve(
    `loro-crdt/bundler/${MEMORY_SYNC_WASM_NAME}`,
  )
}
// The skill of the computer eval binding. It ships beside omo.js and not under plugin/skills, which every session loads:
// the component contributes it only together with the binding.
export const COMPUTER_SKILL_ASSET_NAME = join("computer-use", "SKILL.md")
export const computerSkillAssetSource = join(repoRoot, "packages", "omo-senpi", "skills", COMPUTER_SKILL_ASSET_NAME)
// The computer-use prelude JSON: bundled modules read it from beside the bundle (extensions/), the
// same contract as the staged personas, so omo.js carries none of the ~29 KB of prelude text (#9113).
export const COMPUTER_PRELUDE_ASSET_NAME = "assets.generated.json"
export const computerPreludeAssetSource = join(
  repoRoot,
  "packages",
  "senpi-desktop-prelude",
  "src",
  "assets.generated.json",
)
