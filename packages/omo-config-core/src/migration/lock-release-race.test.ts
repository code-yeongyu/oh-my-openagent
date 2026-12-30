import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { acquireMigrationLock, migrationLockPath } from "./lock"
import { createMigrationFileSystem, DEFAULT_MIGRATION_FILE_SYSTEM, type MigrationClock } from "./types"

function virtualClock(start: number): MigrationClock {
  let now = start
  return {
    now: () => now,
    sleep: (milliseconds) => {
      now += milliseconds
    },
  }
}

describe("migration lock release race (#17502)", () => {
  const directories: string[] = []

  afterEach(() => {
    while (directories.length > 0) {
      const directory = directories.pop()
      if (directory !== undefined) rmSync(directory, { force: true, recursive: true })
    }
  })

  test("#given a real filesystem and a busy mutation guard #when the old holder releases before takeover #then the successor lock survives", () => {
    const home = mkdtempSync(join(tmpdir(), "omo-migration-lock-17502-"))
    directories.push(home)
    const env = { HOME: home }
    const lockPath = migrationLockPath(env)
    const guardPath = lockPath + ".guard"
    const holderA = acquireMigrationLock({
      clock: virtualClock(0),
      env,
      fileSystem: DEFAULT_MIGRATION_FILE_SYSTEM,
      process: { isAlive: () => true, pid: 1001 },
    })
    if (holderA === null) throw new Error("Expected holder A to acquire")
    writeFileSync(guardPath, JSON.stringify({ leaseExpiresAt: 1_000, nonce: "guard-b", pid: 2002 }) + "\n", "utf-8")

    holderA.release()
    rmSync(guardPath)

    const holderB = acquireMigrationLock({
      clock: virtualClock(90_001),
      env,
      fileSystem: DEFAULT_MIGRATION_FILE_SYSTEM,
      process: { isAlive: () => true, pid: 2002 },
    })
    const holderC = acquireMigrationLock({
      clock: virtualClock(90_002),
      env,
      fileSystem: DEFAULT_MIGRATION_FILE_SYSTEM,
      process: { isAlive: () => true, pid: 3003 },
    })

    expect(holderB).not.toBeNull()
    expect(holderC).toBeNull()
    expect(existsSync(lockPath)).toBe(true)
    expect(readFileSync(lockPath, "utf-8")).toContain('"pid":2002')
    expect(readFileSync(lockPath, "utf-8")).toContain('"nonce":')
    holderB?.release()
    expect(existsSync(lockPath)).toBe(false)
  })

  test("#given removeIfContentsMatchSync quarantines a mismatched lock #when a contender publishes a fresh lock right before restore #then the contender lock survives without being overwritten", () => {
    const home = mkdtempSync(join(tmpdir(), "omo-migration-lock-17502-remove-restore-"))
    directories.push(home)
    const lockPath = migrationLockPath({ HOME: home })
    mkdirSync(dirname(lockPath), { recursive: true })
    const initialContent = JSON.stringify({ leaseExpiresAt: 1000, nonce: "holder-b", pid: 2002 }) + "\n"
    const contenderContent = JSON.stringify({ leaseExpiresAt: 2000, nonce: "contender-c", pid: 3003 }) + "\n"
    writeFileSync(lockPath, initialContent, "utf-8")

    let hookFired = false
    const fileSystem = createMigrationFileSystem({
      beforeRestore: (targetPath, operation) => {
        if (targetPath === lockPath && operation === "remove-mismatch") {
          hookFired = true
          writeFileSync(targetPath, contenderContent, { encoding: "utf-8", flag: "wx" })
        }
      },
    })

    const removed = fileSystem.removeIfContentsMatchSync(
      lockPath,
      JSON.stringify({ leaseExpiresAt: 500, nonce: "stale-holder-a", pid: 1001 }) + "\n",
    )

    expect(hookFired).toBe(true)
    expect(removed).toBe(false)
    expect(readFileSync(lockPath, "utf-8")).toBe(contenderContent)
  })

  test("#given replaceIfContentsMatchSync quarantines a mismatched lock #when a contender publishes a fresh lock right before restore #then the contender lock survives without being overwritten", () => {
    const home = mkdtempSync(join(tmpdir(), "omo-migration-lock-17502-replace-mismatch-"))
    directories.push(home)
    const lockPath = migrationLockPath({ HOME: home })
    mkdirSync(dirname(lockPath), { recursive: true })
    const initialContent = JSON.stringify({ leaseExpiresAt: 1000, nonce: "holder-b", pid: 2002 }) + "\n"
    const contenderContent = JSON.stringify({ leaseExpiresAt: 2000, nonce: "contender-c", pid: 3003 }) + "\n"
    writeFileSync(lockPath, initialContent, "utf-8")

    let hookFired = false
    const fileSystem = createMigrationFileSystem({
      beforeRestore: (targetPath, operation) => {
        if (targetPath === lockPath && operation === "replace-mismatch") {
          hookFired = true
          writeFileSync(targetPath, contenderContent, { encoding: "utf-8", flag: "wx" })
        }
      },
    })

    const replaced = fileSystem.replaceIfContentsMatchSync(
      lockPath,
      JSON.stringify({ leaseExpiresAt: 500, nonce: "stale-holder-a", pid: 1001 }) + "\n",
      JSON.stringify({ leaseExpiresAt: 3000, nonce: "stale-holder-a", pid: 1001 }) + "\n",
    )

    expect(hookFired).toBe(true)
    expect(replaced).toBe(false)
    expect(readFileSync(lockPath, "utf-8")).toBe(contenderContent)
  })

  test("#given holder A renews its lock #when a contender publishes a fresh lock right before replace publish #then the contender lock survives and renew throws ownership lost", () => {
    const home = mkdtempSync(join(tmpdir(), "omo-migration-lock-17502-renew-eexist-"))
    directories.push(home)
    const env = { HOME: home }
    const lockPath = migrationLockPath(env)
    const contenderContent = JSON.stringify({ leaseExpiresAt: 60_000, nonce: "contender-b", pid: 2002 }) + "\n"

    let hookFired = false
    const fileSystem = createMigrationFileSystem({
      beforeRestore: (targetPath, operation) => {
        if (targetPath === lockPath && operation === "replace-publish") {
          hookFired = true
          writeFileSync(targetPath, contenderContent, { encoding: "utf-8", flag: "wx" })
        }
      },
    })

    const holderA = acquireMigrationLock({
      clock: virtualClock(0),
      env,
      fileSystem,
      process: { isAlive: () => true, pid: 1001 },
    })
    if (holderA === null) throw new Error("Expected holder A to acquire")

    expect(() => holderA.renew()).toThrow("Migration lock ownership was lost")
    expect(hookFired).toBe(true)
    expect(readFileSync(lockPath, "utf-8")).toBe(contenderContent)
  })
})
