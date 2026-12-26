/// <reference types="bun-types" />

import { describe, expect, test, beforeAll, afterAll } from "bun:test"
import { mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const { invalidateOpenCodePluginCache } = await import("./invalidate-plugin-cache.ts")

const originalXdgCacheHome = process.env.XDG_CACHE_HOME
const tempPaths: string[] = []

function createTempPath(prefix: string): string {
  const tempPath = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempPaths.push(tempPath)
  return tempPath
}

afterAll(() => {
  if (originalXdgCacheHome === undefined) {
    delete process.env.XDG_CACHE_HOME
  } else {
    process.env.XDG_CACHE_HOME = originalXdgCacheHome
  }

  for (const tempPath of tempPaths.splice(0)) {
    rmSync(tempPath, { recursive: true, force: true })
  }
})

describe("invalidateOpenCodePluginCache", () => {
  test("removes versioned plugin sandbox directories", () => {
    // given
    const cacheDir = createTempPath("opencode-cache")
    process.env.XDG_CACHE_HOME = cacheDir
    const opencodeCacheDir = join(cacheDir, "opencode")
    const packagesDir = join(opencodeCacheDir, "packages")
    
    mkdirSync(join(packagesDir, ".oh-my-opencode@latest.gen-5.1.190-1-123", "node_modules", "oh-my-opencode"), { recursive: true })
    writeFileSync(join(packagesDir, ".oh-my-opencode@latest.gen-5.1.190-1-123", "node_modules", "oh-my-opencode", "package.json"), JSON.stringify({ name: "oh-my-opencode", version: "5.1.190" }))

    // when
    invalidateOpenCodePluginCache()

    // then
    const entries = Array.from(Bun.file(packagesDir).readdir() || [])
    expect(entries.some(e => e.startsWith(".oh-my-opencode"))).toBe(false)
  })

  test("removes symlink entries pointing to versioned directories", () => {
    // given
    const cacheDir = createTempPath("opencode-cache")
    process.env.XDG_CACHE_HOME = cacheDir
    const opencodeCacheDir = join(cacheDir, "opencode")
    const packagesDir = join(opencodeCacheDir, "packages")
    
    const versionedDir = join(packagesDir, ".oh-my-opencode@latest.gen-5.1.190-1-123", "node_modules", "oh-my-opencode")
    mkdirSync(versionedDir, { recursive: true })
    writeFileSync(join(versionedDir, "package.json"), JSON.stringify({ name: "oh-my-opencode", version: "5.1.190" }))
    symlinkSync(".oh-my-opencode@latest.gen-5.1.190-1-123", join(packagesDir, "oh-my-opencode@latest"), "dir")

    // when
    invalidateOpenCodePluginCache()

    // then
    expect(Bun.file(join(packagesDir, "oh-my-opencode@latest")).exists()).toBe(false)
    expect(Bun.file(join(versionedDir, "package.json")).exists()).toBe(false)
  })

  test("handles missing plugins directory gracefully", () => {
    // given
    const cacheDir = createTempPath("opencode-cache")
    process.env.XDG_CACHE_HOME = cacheDir
    // Don't create the opencode directory

    // when - should not throw
    expect(() => invalidateOpenCodePluginCache()).not.toThrow()

    // then - directory still exists
    expect(Bun.file(cacheDir).exists()).toBe(true)
  })
})
