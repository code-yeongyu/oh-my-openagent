import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

import { canonicalUltraworkDirectiveRelativePath } from "../packages/omo-codex/plugin/scripts/canonical-ultrawork-directive.mjs"

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const CODEX_PLUGIN = "packages/omo-codex/plugin"

const portable = (path) => path.split(sep).join("/")
const readManifest = (path) => JSON.parse(readFileSync(path, "utf8"))

// The manifests whose production dependencies the Codex cache install resolves: the plugin root and every component.
function codexPluginManifests(repoRoot) {
  const components = join(repoRoot, CODEX_PLUGIN, "components")
  return [
    join(repoRoot, CODEX_PLUGIN, "package.json"),
    ...readdirSync(components, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(components, entry.name, "package.json"))
      .filter((path) => existsSync(path)),
  ]
}

// Runtime targets only: a missing .d.ts cannot break an install, a missing module can. A pattern export ("./lsp/*")
// names no single file, so it is not a required path.
function runtimeTargets(manifest) {
  const exports = typeof manifest.exports === "string" ? [manifest.exports] : Object.values(manifest.exports ?? {})
  const bins = typeof manifest.bin === "string" ? [manifest.bin] : Object.values(manifest.bin ?? {})
  return [
    ...exports.flatMap((entry) =>
      typeof entry === "string"
        ? [entry]
        : [entry?.import, entry?.default].filter((target) => typeof target === "string"),
    ),
    ...bins,
    ...(typeof manifest.main === "string" ? [manifest.main] : []),
  ]
    .filter((target) => !target.includes("*"))
    .map((target) => target.replace(/^\.\//, ""))
}

/**
 * Every path a production `file:` dependency of the Codex plugin needs in the published payload (#11351). npm links
 * such a dependency at install time, so a payload without its manifest or a runtime target leaves a dangling link or
 * dies at `npm run sync:skills` (lazycodex-ai@5.0.0-beta.43 shipped without shared-skills' skill-source-filter.mjs).
 * Derived from the manifests, so a new workspace dependency is covered without editing this list.
 */
export function requiredFileDependencyPaths(repoRoot = REPO_ROOT) {
  const required = new Set()
  for (const manifestPath of codexPluginManifests(repoRoot)) {
    for (const spec of Object.values(readManifest(manifestPath).dependencies ?? {})) {
      if (typeof spec !== "string" || !spec.startsWith("file:")) continue
      const target = resolve(dirname(manifestPath), spec.slice("file:".length))
      const directory = portable(relative(repoRoot, target))
      required.add(`${directory}/package.json`)
      for (const file of runtimeTargets(readManifest(join(target, "package.json"))))
        required.add(`${directory}/${file}`)
    }
  }
  return [...required].sort()
}

// The cache installer materializes the canonical ultrawork directive into the plugin root only when
// the published payload carries it, and sync-skills.mjs then reads it. lazycodex-ai@5.0.0-beta.43
// shipped that path while oh-my-openagent@5.0.0-beta.43 did not, so the second payload died at
// `npm run sync:skills` with ENOENT while passing this verifier.
export function requiredCodexInstallPaths(repoRoot = REPO_ROOT) {
  return [
    "packages/omo-codex/scripts/install-local.mjs",
    "packages/omo-codex/scripts/install-dist/install-local.mjs",
    portable(canonicalUltraworkDirectiveRelativePath),
    ...requiredFileDependencyPaths(repoRoot),
  ]
}

export function findMissingPayloadPaths(packedPaths, requiredPaths) {
  const packed = new Set(packedPaths)
  return requiredPaths.filter((requiredPath) => !packed.has(requiredPath))
}
