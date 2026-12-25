import { lstatSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { getOpenCodeCacheDir } from "./data-path"
import { ACCEPTED_PACKAGE_NAMES } from "./plugin-identity"

const OPENCODE_PLUGIN_PACKAGES = ACCEPTED_PACKAGE_NAMES

/**
 * Invalidates the OpenCode plugin cache to ensure fresh plugin versions are loaded.
 *
 * This is needed because when npm skips postinstall scripts (via `npm install --ignore-scripts`
 * or npm 11's `allowScripts` warning), the cache is not cleared and OpenCode keeps loading
 * the old plugin version from cache.
 *
 * The function removes cached plugin directories under:
 * - `~/.cache/opencode/packages/oh-my-opencode@*`
 * - `~/.cache/opencode/packages/oh-my-openagent@*`
 * - `~/.cache/opencode/packages/oh-my-opencode` (legacy unprefixed names may also exist)
 *
 * This is a best-effort operation; it never throws or fails the calling flow.
 */
export function invalidateOpenCodePluginCache(): void {
  const cacheDir = getOpenCodeCacheDir()
  const packagesDir = join(cacheDir, "packages")
  const packagePrefixes = OPENCODE_PLUGIN_PACKAGES.map((name) => `${name}@`)

  // Also check for unprefixed package names (legacy/edge case)
  const allPrefixes = [...packagePrefixes, ...OPENCODE_PLUGIN_PACKAGES]

  for (const parentDir of [cacheDir, packagesDir] as const) {
    try {
      for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
        if (entry.isDirectory() && allPrefixes.some((prefix) => entry.name.startsWith(prefix))) {
          rmSync(join(parentDir, entry.name), { recursive: true, force: true })
        }
        // Handle symlink entries (e.g., oh-my-opencode@latest -> .oh-my-opencode@latest.gen-...)
        if (entry.isSymbolicLink() && allPrefixes.some((prefix) => entry.name.startsWith(prefix))) {
          rmSync(join(parentDir, entry.name), { force: true })
        }
      }
    } catch {
      // Cache invalidation is best-effort; failures are silently ignored.
    }
  }
}
