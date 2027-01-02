// The synchronous half of the Claude Code executable lookup: where a pinned executable lives in the cache. omo.js keeps
// only this; the download, integrity check and extraction (./acquire.ts) load as the #omo-claude-code-runtime sidecar
// the first time an anthropic-subscription turn needs the executable (#12305).

import { dirname, join } from "node:path"

export type ClaudeCodePin = {
  readonly name: string
  readonly version: string
  readonly integrity: string
  readonly claudeCodeVersion?: string
}

export function executableName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "claude.exe" : "claude"
}

/** Beside the versioned runtimes, not inside one, so an omo update that keeps the pin keeps the download (#18490). */
export function claudeCodeCacheRoot(runtimeDir: string): string {
  return join(dirname(runtimeDir), "claude-code")
}

export function cachedExecutablePath(cacheRoot: string, pin: ClaudeCodePin, platform: NodeJS.Platform): string {
  return join(cacheRoot, pin.name.replace("/", "+"), pin.version, executableName(platform))
}
