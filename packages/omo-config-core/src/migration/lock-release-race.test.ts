import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { acquireMigrationLock, migrationLockPath } from "./lock"
import { DEFAULT_MIGRATION_FILE_SYSTEM, type MigrationClock } from "./types"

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
})
