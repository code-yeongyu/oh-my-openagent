import { describe, expect, test } from "bun:test"
import { acquireMigrationLock, migrationLockPath, type MigrationLock } from "./lock"
import { MemoryMigrationFileSystem, migrationFixture } from "./migration-test-support"
import type { MigrationClock } from "./types"

const lockPath = migrationLockPath(migrationFixture.env)
const guardPath = `${lockPath}.guard`

function virtualClock(start: number): MigrationClock {
  let now = start
  return {
    now: () => now,
    sleep: (milliseconds) => {
      now += milliseconds
    },
  }
}

function acquireAs(fileSystem: MemoryMigrationFileSystem, pid: number, start: number): MigrationLock | null {
  return acquireMigrationLock({
    clock: virtualClock(start),
    env: migrationFixture.env,
    fileSystem,
    process: { isAlive: () => true, pid },
  })
}

describe("migration lock release race (#17502)", () => {
  test("#given a busy mutation guard #when the old holder releases while a successor takes over #then the successor's lock survives", () => {
    // given
    const fileSystem = new MemoryMigrationFileSystem()
    const holderA = acquireAs(fileSystem, 1001, 0)
    if (holderA === null) throw new Error("Expected holder A to acquire")
    fileSystem.files.set(guardPath, `${JSON.stringify({ leaseExpiresAt: 1_000, pid: 4004 })}\n`)
    let holderB: MigrationLock | null = null
    const takeOverAsB = (): void => {
      fileSystem.files.delete(guardPath)
      holderB = acquireAs(fileSystem, 2002, 90_001)
    }
    // when
    holderA.release()
    takeOverAsB()
    const holderC = acquireAs(fileSystem, 3003, 90_002)

    // then
    expect(holderB).not.toBeNull()
    expect(fileSystem.readFileSync(lockPath, "utf-8")).toContain(`"pid":2002`)
    expect(holderC).toBeNull()
    expect(fileSystem.readFileSync(lockPath, "utf-8")).toContain(`"nonce":`)
  })
})
