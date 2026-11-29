import * as path from "node:path"
import * as os from "node:os"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { accessSync, constants, mkdirSync } from "node:fs"
import { resolveXdgDataDir } from "@oh-my-opencode/utils"

import { CACHE_DIR_NAME } from "./plugin-identity"

function resolveWritableDirectory(preferredDir: string, fallbackSuffix: string): string {
  try {
    mkdirSync(preferredDir, { recursive: true })
    accessSync(preferredDir, constants.W_OK)
    return preferredDir
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error
    }

    const fallbackDir = path.join(os.tmpdir(), fallbackSuffix)
    mkdirSync(fallbackDir, { recursive: true })
    return fallbackDir
  }
}

/**
 * Returns the user-level data directory.
 * Matches OpenCode's behavior via xdg-basedir:
 * - All platforms: XDG_DATA_HOME or ~/.local/share
 *
 * Note: OpenCode uses xdg-basedir which returns ~/.local/share on ALL platforms
 * including Windows, so we match that behavior exactly.
 */
export function getDataDir(): string {
  return resolveXdgDataDir("opencode")
}

/**
 * Returns the OpenCode storage directory path.
 * All platforms: ~/.local/share/opencode/storage
 */
export function getOpenCodeStorageDir(): string {
  return path.join(getDataDir(), "opencode", "storage")
}

/**
 * Returns the user-level cache directory.
 * Matches OpenCode's behavior via xdg-basedir:
 * - All platforms: XDG_CACHE_HOME or ~/.cache
 */
export function getCacheDir(): string {
  const preferredDir = process.env.XDG_CACHE_HOME ?? path.join(userHomeDir(), ".cache")
  return resolveWritableDirectory(preferredDir, "opencode-cache")
}

/**
 * Returns the oh-my-opencode cache directory.
 * All platforms: ~/.cache/oh-my-opencode
 */
export function getOmoOpenCodeCacheDir(): string {
  return path.join(getCacheDir(), CACHE_DIR_NAME)
}

/**
 * Returns the OpenCode cache directory (for reading OpenCode's cache).
 * All platforms: ~/.cache/opencode
 */
export function getOpenCodeCacheDir(): string {
  return path.join(getCacheDir(), "opencode")
}
