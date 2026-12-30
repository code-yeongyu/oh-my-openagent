import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { DURABLE_JSON_FS, DURABLE_JSON_FS_ASYNC, DURABLE_JSON_LOCK_OPTIONS } from "./durable-json"
import {
  pruneMissingStoreIndexEntries,
  pruneMissingStoreIndexEntriesSync,
  readTaskStoreIndex,
  registerStoreIndex,
  StoreIndexUnavailableError,
  taskStoreIndexPath,
} from "./store-index"

const dirs: string[] = []

// The store index is the host runner's admission precondition, and the rpc-host-sharding plan keeps the host
// runner off win32 (U6: "the host runner is never used on win32"; Must NOT: "`RpcHostRunner` still unused
// there"). The 800-store case - 32 processes, each new store a whole-index rewrite under one lock - measures
// lock contention on a path no win32 session takes.
const posixHostRunnerTest = test.skipIf(process.platform === "win32")

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function indexPath(): string {
  const agentDir = mkdtempSync(join(tmpdir(), "dh-t7-index-"))
  dirs.push(agentDir)
  return taskStoreIndexPath(agentDir)
}

describe("registerStoreIndex", () => {
  test("#given a store registered twice #when read back #then it is listed once with the time it was first registered", async () => {
    // given
    const path = indexPath()
    let now = 1_000

    // when
    await registerStoreIndex({ indexPath: path, storeDir: "/p1/.omo/senpi-task", now: () => now })
    now = 2_000
    await registerStoreIndex({ indexPath: path, storeDir: "/p1/.omo/senpi-task", now: () => now })

    // then
    expect(readTaskStoreIndex(path)).toEqual({
      version: 1,
      stores: {
        [resolve("/p1/.omo/senpi-task")]: {
          first_seen: new Date(1_000).toISOString(),
          last_seen: new Date(1_000).toISOString(),
        },
      },
    })
  })

  test("#given a store already in the index #when it is registered again #then the index file is not rewritten", async () => {
    // given - an mtime far in the past, so any rewrite (a new file renamed over it) shows
    const path = indexPath()
    await registerStoreIndex({ indexPath: path, storeDir: "/p1/.omo/senpi-task", now: Date.now })
    const past = new Date(Date.now() - 3_600_000)
    utimesSync(path, past, past)
    const before = statSync(path)

    // when
    await registerStoreIndex({ indexPath: path, storeDir: "/p1/.omo/senpi-task", now: Date.now })

    // then
    const after = statSync(path)
    expect({ ino: after.ino, mtimeMs: after.mtimeMs }).toEqual({ ino: before.ino, mtimeMs: before.mtimeMs })
  })

  test("#given a new store #when it is admitted #then the index write yields to the event loop instead of running its fsyncs on it", async () => {
    // given - admission runs on the session's event loop; a durable write done there with fsyncSync holds every
    // timer, socket and prompt for as long as the disk takes (95 s on a VM disk flushing other containers, #10846).
    // A write whose syscalls run on the libuv pool lets a macrotask queued beside it run before it settles.
    const path = indexPath()
    let admissionSettled = false
    let loopRanFirst: boolean | undefined
    const loopTurn = new Promise<void>((resolveTurn) =>
      setImmediate(() => {
        loopRanFirst = !admissionSettled
        resolveTurn()
      }),
    )

    // when
    await registerStoreIndex({ indexPath: path, storeDir: "/p1/.omo/senpi-task", now: Date.now }).then(() => {
      admissionSettled = true
    })
    await loopTurn

    // then
    expect(loopRanFirst).toBe(true)
    expect(Object.keys(readTaskStoreIndex(path).stores)).toEqual([resolve("/p1/.omo/senpi-task")])
  })

  posixHostRunnerTest(
    "#given a same-process admission whose durable write outlasts the lock's holder budget #when a second store is admitted from this process #then it waits for the first and both land",
    async () => {
      // given - the time is the behavior: the index lock's holder budget (10 s) bounds how long a waiter spins on
      // another holder. A same-process second admission (pre-warm plus an auto spawn's gate) must wait for the first
      // one instead, as it did when that write froze the loop, not fail with store_index_unavailable (#10868).
      const path = indexPath()
      const writeStarted = Promise.withResolvers<void>()
      const releaseWrite = Promise.withResolvers<void>()
      const slowFs = {
        read: DURABLE_JSON_FS_ASYNC.read,
        write: async (target: string, text: string) => {
          writeStarted.resolve()
          await releaseWrite.promise
          await DURABLE_JSON_FS_ASYNC.write(target, text)
        },
      }
      const first = registerStoreIndex({ indexPath: path, storeDir: "/p1/.omo/senpi-task", now: Date.now, fs: slowFs })
      await writeStarted.promise

      // when - the second admission starts while the first holds the lock, and the first outlasts the holder budget
      const second = registerStoreIndex({ indexPath: path, storeDir: "/p2/.omo/senpi-task", now: Date.now }).then(
        () => "admitted",
        (error: unknown) => error,
      )
      await new Promise((resolveWait) => setTimeout(resolveWait, DURABLE_JSON_LOCK_OPTIONS.holderWaitMs + 1_000))
      releaseWrite.resolve()
      await first

      // then
      expect(await second).toBe("admitted")
      expect(Object.keys(readTaskStoreIndex(path).stores).sort()).toEqual(
        [resolve("/p1/.omo/senpi-task"), resolve("/p2/.omo/senpi-task")].sort(),
      )
    },
    30_000,
  )

  test("#given a write whose read-back does not contain the store #when registering #then it is unavailable", async () => {
    // given - the write lands nowhere: every read returns the empty index
    const path = indexPath()
    const fs = { read: () => undefined, write: () => undefined }

    // when
    const failure = await registerStoreIndex({ indexPath: path, storeDir: "/tmp/x-store", now: Date.now, fs }).catch(
      (error: unknown) => error,
    )

    // then
    expect(failure).toBeInstanceOf(StoreIndexUnavailableError)
  })

  test("#given a corrupt index #when registering #then it is unavailable and the file is left as it was", async () => {
    // given
    const path = indexPath()
    DURABLE_JSON_FS.write(path, "{not json")

    // when
    const failure = await registerStoreIndex({ indexPath: path, storeDir: "/tmp/x-store", now: Date.now }).catch(
      (error: unknown) => error,
    )

    // then
    expect(failure).toBeInstanceOf(StoreIndexUnavailableError)
    expect(DURABLE_JSON_FS.read(path)).toBe("{not json")
  })

  test("#given a parent path that is a file #when registering #then it is unavailable", async () => {
    // given
    const path = indexPath()
    const agentDir = join(path, "..", "..")
    writeFileSync(join(agentDir, "rpc"), "file")

    // when
    const failure = await registerStoreIndex({ indexPath: path, storeDir: "/tmp/x-store", now: Date.now }).catch(
      (error: unknown) => error,
    )

    // then
    expect(failure).toBeInstanceOf(StoreIndexUnavailableError)
  })

  test("#given pruning paused after its read #when another registration starts #then the index lock preserves the new store", async () => {
    const path = indexPath()
    const existingStore = join(dirname(path), "existing-store")
    mkdirSync(existingStore, { recursive: true })
    await registerStoreIndex({ indexPath: path, storeDir: "/tmp/missing-store", now: Date.now })

    let releaseRead: (() => void) | undefined
    const readHeld = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let reportRead: (() => void) | undefined
    const readReached = new Promise<void>((resolve) => {
      reportRead = resolve
    })
    const prune = pruneMissingStoreIndexEntries(path, {
      _test: {
        afterRead: async () => {
          reportRead?.()
          await readHeld
        },
      },
    })
    await readReached
    const register = registerStoreIndex({ indexPath: path, storeDir: existingStore, now: Date.now })
    releaseRead?.()

    const [removed] = await Promise.all([prune, register])

    expect(removed).toEqual([resolve("/tmp/missing-store")])
    expect(Object.keys(readTaskStoreIndex(path).stores)).toEqual([existingStore])
  })

  test("#given a live holder that keeps the index lock past a record lock's budget #when another store registers #then it waits for the holder and lands", async () => {
    // given - a live holder slowed the way a loaded host slows an fsynced rewrite of the index
    const path = indexPath()
    const existingStore = join(dirname(path), "existing-store")
    mkdirSync(existingStore, { recursive: true })
    await registerStoreIndex({ indexPath: path, storeDir: existingStore, now: Date.now })
    let reportHeld: (() => void) | undefined
    const held = new Promise<void>((resolve) => {
      reportHeld = resolve
    })
    const slowHolder = pruneMissingStoreIndexEntries(path, {
      _test: {
        afterLockAcquired: async () => {
          reportHeld?.()
          await Bun.sleep(1_500)
        },
      },
    })
    await held

    // when
    const registered = registerStoreIndex({ indexPath: path, storeDir: "/p2/.omo/senpi-task", now: Date.now })

    // then
    await Promise.all([slowHolder, registered])
    expect(Object.keys(readTaskStoreIndex(path).stores).sort()).toEqual(
      [existingStore, resolve("/p2/.omo/senpi-task")].sort(),
    )
  })

  test("#given compiled launcher pruning #when one indexed store is missing #then the sync port removes only that entry", async () => {
    const path = indexPath()
    const existingStore = join(dirname(path), "existing-store")
    mkdirSync(existingStore, { recursive: true })
    await registerStoreIndex({ indexPath: path, storeDir: existingStore, now: Date.now })
    await registerStoreIndex({ indexPath: path, storeDir: "/tmp/missing-sync-store", now: Date.now })

    expect(pruneMissingStoreIndexEntriesSync(path)).toEqual([resolve("/tmp/missing-sync-store")])
    expect(Object.keys(readTaskStoreIndex(path).stores)).toEqual([existingStore])
  })

  posixHostRunnerTest(
    "#given 32 processes each registering 25 distinct stores at once #when they all finish #then every one of the 800 stores is in the index",
    async () => {
      // given
      const path = indexPath()
      const writer = join(import.meta.dir, "__fixtures__", "register-stores.ts")

      // when
      const writers = Array.from({ length: 32 }, (_, writerIndex) =>
        Bun.spawn([process.execPath, writer, path, `p${writerIndex}`, "25"], { stdout: "pipe", stderr: "pipe" }),
      )
      const failed = (
        await Promise.all(
          writers.map(async (child) => ({ code: await child.exited, stderr: await new Response(child.stderr).text() })),
        )
      ).filter((exit) => exit.code !== 0)

      // then
      expect(failed).toEqual([])
      expect(Object.keys(readTaskStoreIndex(path).stores)).toHaveLength(800)
    },
    60_000,
  )
})

// omo#12194: the index lock is the first writer of `<agentDir>/rpc`, which senpi's RPC host refuses as a key root once
// group or others can write it. POSIX only: Windows has no umask and the key root's mode rule does not apply there.
describe.skipIf(process.platform === "win32")("store index under umask 0002 (omo#12194)", () => {
  function freshAgentDir(): string {
    const home = mkdtempSync(join(tmpdir(), "omo-12194-"))
    dirs.push(home)
    const agentDir = join(home, "agent")
    mkdirSync(agentDir, { mode: 0o700 })
    return agentDir
  }

  async function underUmask(umask: number, run: () => Promise<unknown>): Promise<void> {
    const previous = process.umask(umask)
    try {
      await run()
    } finally {
      process.umask(previous)
    }
  }

  const modeOf = (path: string) => statSync(path).mode & 0o777

  test("#given a fresh 0700 agent dir #when the first child store is admitted #then rpc/ is created 0700, not group-writable", async () => {
    // given
    const agentDir = freshAgentDir()

    // when
    await underUmask(0o002, () =>
      registerStoreIndex({ indexPath: taskStoreIndexPath(agentDir), storeDir: "/stores/a", now: () => 1 }),
    )

    // then
    expect(modeOf(join(agentDir, "rpc"))).toBe(0o700)
  })

  test("#given an rpc/ dir that already exists 0775 #when a store is admitted #then its mode is left for the key check to refuse", async () => {
    // given
    const agentDir = freshAgentDir()
    await underUmask(0o002, async () => mkdirSync(join(agentDir, "rpc")))

    // when
    await underUmask(0o002, () =>
      registerStoreIndex({ indexPath: taskStoreIndexPath(agentDir), storeDir: "/stores/a", now: () => 1 }),
    )

    // then
    expect(modeOf(join(agentDir, "rpc"))).toBe(0o775)
  })
})
