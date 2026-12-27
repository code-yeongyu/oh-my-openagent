import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  acquirePluginSandboxLease,
  getPluginSandboxRoot,
  isPluginSandboxSymlink,
  readPluginSandboxVersion,
} from "../../../shared/opencode-plugin-sandbox"
import { pruneRetiredPluginSandboxes } from "../../../shared/opencode-plugin-sandbox-generations"
import { trackPluginSandbox } from "./sandbox-refresh"
import { stagePluginSandboxUpdate } from "./sandbox-stage"

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-sandbox-stage-"))
  tempDirs.push(dir)
  return dir
}

function writePackageFixture(rootDir: string, pkgName: string, version: string): void {
  const pkgDir = join(rootDir, "node_modules", pkgName)
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: pkgName, version }))
}

function seedSandbox(cacheDir: string, spec: string, pkgName: string, version: string): string {
  const sandboxDir = join(getPluginSandboxRoot(cacheDir), spec)
  mkdirSync(sandboxDir, { recursive: true })
  writeFileSync(join(sandboxDir, "package.json"), JSON.stringify({ dependencies: { [pkgName]: version } }))
  writePackageFixture(sandboxDir, pkgName, version)
  return sandboxDir
}

function createFakeBunInstall(pkgName: string, installedVersion: string, calls: string[]) {
  return async ({ workspaceDir }: { outputMode: "pipe" | "inherit"; workspaceDir: string }) => {
    calls.push(workspaceDir)
    writePackageFixture(workspaceDir, pkgName, installedVersion)
    return { success: true }
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("stagePluginSandboxUpdate", () => {
  test("#given overlapping live OpenCode processes on a plain sandbox #when staging an update #then new processes get the new version immediately and the retired sandbox survives until the last old process exits", async () => {
    // given - two live processes hold leases on the initial OpenCode-created plain sandbox
    const cacheDir = tempDir()
    const spec = "oh-my-openagent@latest"
    const entryDir = seedSandbox(cacheDir, spec, "oh-my-openagent", "5.1.120")
    const p1Callbacks: Array<() => void> = []
    const p2Callbacks: Array<() => void> = []
    const p1Pid = process.pid
    const p2Pid = process.ppid
    trackPluginSandbox(entryDir, {
      cacheDir,
      pid: p1Pid,
      onExit: (cb) => {
        p1Callbacks.push(cb)
      },
    })
    acquirePluginSandboxLease(entryDir, p2Pid)
    p2Callbacks.push(() => {
      pruneRetiredPluginSandboxes(cacheDir, spec, { releasingPid: p2Pid })
    })

    const installCalls: string[] = []

    // when - p1 stages and activates 5.1.164 while both p1 and p2 are still alive
    const result = await stagePluginSandboxUpdate({
      sandboxDir: entryDir,
      cacheDir,
      currentVersion: "5.1.120",
      targetVersion: "5.1.164",
      pid: p1Pid,
      runBunInstall: createFakeBunInstall("oh-my-openagent", "5.1.164", installCalls),
      log: () => {},
    })

    // then - entryDir immediately resolves to 5.1.164 via symlink, while retired 5.1.120 stays on disk for live leases
    expect(result.status).toBe("staged")
    expect(installCalls).toHaveLength(1)
    expect(isPluginSandboxSymlink(entryDir)).toBe(true)
    expect(readPluginSandboxVersion(entryDir)).toBe("5.1.164")

    const packagesDir = getPluginSandboxRoot(cacheDir)
    const retiredDirs = readdirSync(packagesDir).filter((name) => name.startsWith(`.${spec}.retired-`))
    expect(retiredDirs).toHaveLength(1)
    const retiredDirName = retiredDirs[0]
    if (!retiredDirName) throw new Error("expected retired sandbox directory")
    const retiredDir = join(packagesDir, retiredDirName)
    expect(readPluginSandboxVersion(retiredDir)).toBe("5.1.120")

    // when - p1 exits while p2 is still alive
    p1Callbacks[0]?.()

    // then - retiredDir survives for p2, and active 5.1.164 is untouched
    expect(existsSync(retiredDir)).toBe(true)
    expect(readPluginSandboxVersion(entryDir)).toBe("5.1.164")

    // when - p2 (the last process on 5.1.120) exits
    p2Callbacks[0]?.()

    // then - retiredDir is pruned cleanly while active 5.1.164 remains
    expect(existsSync(retiredDir)).toBe(false)
    expect(readPluginSandboxVersion(entryDir)).toBe("5.1.164")
  })

  test("#given a process running from a versioned generation sandbox #when a newer version is staged #then the symlink switches atomically and the old generation stays intact until that process exits", async () => {
    // given - sandbox already transitioned to versioned generation 5.1.164
    const cacheDir = tempDir()
    const spec = "oh-my-openagent@latest"
    const entryDir = seedSandbox(cacheDir, spec, "oh-my-openagent", "5.1.120")
    const firstInstallCalls: string[] = []
    const firstResult = await stagePluginSandboxUpdate({
      sandboxDir: entryDir,
      cacheDir,
      currentVersion: "5.1.120",
      targetVersion: "5.1.164",
      pid: process.pid,
      runBunInstall: createFakeBunInstall("oh-my-openagent", "5.1.164", firstInstallCalls),
      log: () => {},
    })
    expect(firstResult.status).toBe("staged")
    if (firstResult.status !== "staged") throw new Error("expected staged")
    const gen164Dir = firstResult.sandboxDir

    const p3Callbacks: Array<() => void> = []
    trackPluginSandbox(gen164Dir, {
      cacheDir,
      pid: process.pid,
      onExit: (cb) => {
        p3Callbacks.push(cb)
      },
    })

    // when - 5.1.178 is staged while p3 is still running from gen164Dir
    const secondInstallCalls: string[] = []
    const secondResult = await stagePluginSandboxUpdate({
      sandboxDir: gen164Dir,
      cacheDir,
      currentVersion: "5.1.164",
      targetVersion: "5.1.178",
      pid: process.pid,
      runBunInstall: createFakeBunInstall("oh-my-openagent", "5.1.178", secondInstallCalls),
      log: () => {},
    })

    // then - entryDir now points to 5.1.178, while gen164Dir stays intact for p3
    expect(secondResult.status).toBe("staged")
    expect(lstatSync(entryDir).isSymbolicLink()).toBe(true)
    expect(readPluginSandboxVersion(entryDir)).toBe("5.1.178")
    expect(existsSync(gen164Dir)).toBe(true)
    expect(readPluginSandboxVersion(gen164Dir)).toBe("5.1.164")

    // when - p3 exits
    p3Callbacks[0]?.()

    // then - gen164Dir is pruned and 5.1.178 remains active
    expect(existsSync(gen164Dir)).toBe(false)
    expect(readPluginSandboxVersion(entryDir)).toBe("5.1.178")
  })

  test("#given another window already staged the target version #when staging again #then bun install is skipped", async () => {
    // given
    const cacheDir = tempDir()
    const spec = "oh-my-openagent@latest"
    const entryDir = seedSandbox(cacheDir, spec, "oh-my-openagent", "5.1.164")
    const installCalls: string[] = []

    // when
    const result = await stagePluginSandboxUpdate({
      sandboxDir: entryDir,
      cacheDir,
      currentVersion: "5.1.120",
      targetVersion: "5.1.164",
      runBunInstall: createFakeBunInstall("oh-my-openagent", "5.1.164", installCalls),
      log: () => {},
    })

    // then
    expect(result).toEqual({ status: "already-staged", installedVersion: "5.1.164" })
    expect(installCalls).toHaveLength(0)
  })

  test("#given bun install fails during staging #when staging #then the staging directory is cleaned up and the active sandbox stays intact", async () => {
    // given
    const cacheDir = tempDir()
    const spec = "oh-my-openagent@latest"
    const entryDir = seedSandbox(cacheDir, spec, "oh-my-openagent", "5.1.120")

    // when
    const result = await stagePluginSandboxUpdate({
      sandboxDir: entryDir,
      cacheDir,
      currentVersion: "5.1.120",
      targetVersion: "5.1.164",
      runBunInstall: async () => ({ success: false, error: "network timeout" }),
      log: () => {},
    })

    // then
    expect(result).toEqual({ status: "failed", reason: "network timeout" })
    expect(readPluginSandboxVersion(entryDir)).toBe("5.1.120")
    const leftovers = readdirSync(getPluginSandboxRoot(cacheDir)).filter((name) => name.includes(".staging-"))
    expect(leftovers).toEqual([])
  })

  test("#given an orphaned staging dir from a dead pid #when pruning #then it is removed", () => {
    // given - pid 4_194_305 is above pid_max and never alive
    const cacheDir = tempDir()
    const spec = "oh-my-openagent@latest"
    seedSandbox(cacheDir, spec, "oh-my-openagent", "5.1.120")
    const orphanStaging = join(getPluginSandboxRoot(cacheDir), `.${spec}.staging-4194305-12345-1`)
    mkdirSync(orphanStaging, { recursive: true })

    // when
    const removed = pruneRetiredPluginSandboxes(cacheDir, spec)

    // then
    expect(removed).toContain(orphanStaging)
    expect(existsSync(orphanStaging)).toBe(false)
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "#given the packages directory is read-only #when staging fails to create or activate #then the active sandbox remains intact",
    async () => {
      // given
      const cacheDir = tempDir()
      const spec = "oh-my-openagent@latest"
      const entryDir = seedSandbox(cacheDir, spec, "oh-my-openagent", "5.1.120")
      const packagesDir = getPluginSandboxRoot(cacheDir)
      chmodSync(packagesDir, 0o555)

      try {
        // when
        const result = await stagePluginSandboxUpdate({
          sandboxDir: entryDir,
          cacheDir,
          currentVersion: "5.1.120",
          targetVersion: "5.1.164",
          runBunInstall: createFakeBunInstall("oh-my-openagent", "5.1.164", []),
          log: () => {},
        })

        // then
        expect(result.status).toBe("failed")
        expect(readPluginSandboxVersion(entryDir)).toBe("5.1.120")
      } finally {
        chmodSync(packagesDir, 0o755)
      }
    },
  )
})
