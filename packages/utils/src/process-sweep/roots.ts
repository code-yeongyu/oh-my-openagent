import { existsSync, readdirSync, realpathSync } from "node:fs"
import { userHomeDir } from "../home-directory"
import { join, resolve } from "node:path"

export interface OmoOwnedRootsOptions {
  readonly codexHome?: string
  readonly env?: Record<string, string | undefined>
  readonly extraRoots?: readonly string[]
  readonly homeDir?: string
  readonly pluginRoot?: string
}

/**
 * OMO-owned plugin roots trusted for process matching: the Claude OMO install,
 * the plugin root, and the Codex plugin cache. These roots are plugin-wide;
 * every sweep family matches its processes against the same set.
 */
export function discoverOmoOwnedRoots(options: OmoOwnedRootsOptions = {}): string[] {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? env["HOME"] ?? env["USERPROFILE"] ?? userHomeDir()
  const roots = new Set<string>()
  addRoot(roots, join(homeDir, ".claude", "omo"))
  addRoot(roots, options.pluginRoot)
  for (const root of options.extraRoots ?? []) addRoot(roots, root)
  for (const root of readCodexPluginCacheRoots(options.codexHome ?? env["CODEX_HOME"] ?? join(homeDir, ".codex"))) {
    addRoot(roots, root)
  }
  return [...roots]
}

function readCodexPluginCacheRoots(codexHome: string): string[] {
  const cacheRoot = join(codexHome, "plugins", "cache")
  if (!existsSync(cacheRoot)) return []
  const roots: string[] = []
  for (const publisher of safeReadDir(cacheRoot)) {
    if (!OMO_CODEX_PLUGIN_CACHE_PUBLISHERS.has(publisher)) continue
    const omoRoot = join(cacheRoot, publisher, "omo")
    if (!existsSync(omoRoot)) continue
    for (const version of safeReadDir(omoRoot)) roots.push(join(omoRoot, version))
  }
  return roots
}

function addRoot(roots: Set<string>, root: string | undefined): void {
  if (root === undefined || root.trim().length === 0) return
  const resolved = resolve(root)
  roots.add(resolved)
  roots.add(realpathIfPossible(resolved))
}

function safeReadDir(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch (error) {
    if (isNonFatalFsError(error)) return []
    throw error
  }
}

function realpathIfPossible(path: string): string {
  try {
    return realpathSync(path)
  } catch (error) {
    if (error instanceof Error) return resolve(path)
    throw error
  }
}

function isNonFatalFsError(error: unknown): error is Error {
  if (!(error instanceof Error)) return false
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined
  return typeof code === "string" && ["EACCES", "ENOENT", "ENOTDIR", "EPERM"].includes(code)
}
const OMO_CODEX_PLUGIN_CACHE_PUBLISHERS = new Set(["sisyphuslabs"])
