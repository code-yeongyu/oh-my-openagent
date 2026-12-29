// Bun port of senpi 1cbe1594e353126ab8016bb0183ab82ffc5715d5: test/suite/regressions/3796-grants-store.test.ts.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import * as fsPromises from "node:fs/promises"
import * as timers from "node:timers/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import lockfile from "proper-lockfile"
import {
  addGrant,
  declarationDigest,
  GrantsLockLostError,
  list,
  observe,
  read,
  resolveGrantsStorePath,
  revoke,
  type GrantObservation,
} from "./env-grants-store"
import { createFileGrantStore } from "./env-grant-store"

let root: string
let stop: (() => void) | undefined
const restorers: (() => void)[] = []
const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
const label = { project: "/synthetic/project", skill: "carrier", server: "probe" }
const identity = declarationDigest({ command: "synthetic-probe" })
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")
if (platformDescriptor === undefined) throw new Error("process.platform has no property descriptor")
const platform = platformDescriptor
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "omo-10693-store-"))
})
afterEach(() => {
  Object.defineProperty(process, "platform", platform)
  stop?.()
  stop = undefined
  for (const restore of restorers.splice(0)) restore()
  for (const timer of pendingTimers) clearTimeout(timer)
  pendingTimers.clear()
  fs.rmSync(root, { recursive: true, force: true })
})
function observationStream() {
  const events: GrantObservation[] = []
  const waiters = new Set<{
    predicate: (event: GrantObservation) => boolean
    resolve: (event: GrantObservation) => void
  }>()
  return {
    events,
    listener(event: GrantObservation) {
      events.push(event)
      for (const waiter of waiters)
        if (waiter.predicate(event)) {
          waiters.delete(waiter)
          waiter.resolve(event)
        }
    },
    next(predicate: (event: GrantObservation) => boolean): Promise<GrantObservation> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingTimers.delete(timer)
          waiters.delete(waiter)
          reject(new Error("Expected grant observation did not arrive"))
        }, 10_000)
        pendingTimers.add(timer)
        const waiter = {
          predicate,
          resolve: (event: GrantObservation) => {
            clearTimeout(timer)
            pendingTimers.delete(timer)
            resolve(event)
          },
        }
        waiters.add(waiter)
      })
    },
  }
}

test("resolves under the caller's configured engine directory", () => {
  expect(resolveGrantsStorePath(root)).toBe(join(root, "mcp-env-grants.json"))
})

test("merges concurrent atomic writers and revokes only the selected identity", async () => {
  const path = resolveGrantsStorePath(root)
  const second = declarationDigest({ command: "synthetic-second" })
  await Promise.all([addGrant(path, identity, label, ["ODD_DSN"]), addGrant(path, second, label, ["ODD_COOKIE"])])
  const snapshot = await read(path)
  expect(snapshot.generation).toBe(2)
  expect(snapshot.grants[identity]?.names).toEqual(["ODD_DSN"])
  expect(snapshot.grants[second]?.names).toEqual(["ODD_COOKIE"])
  await revoke(path, identity)
  expect((await read(path)).generation).toBe(3)
  expect((await list(path)).map((grant) => grant.digest)).toEqual([second])
  expect(JSON.parse(fs.readFileSync(path, "utf8"))).toEqual({
    version: 1,
    generation: 3,
    grants: { [second]: { label, names: ["ODD_COOKIE"] } },
  })
  expect(fs.readdirSync(root)).toEqual(["mcp-env-grants.json"])
})

test("keeps valid non-identifier environment names and rejects names with = or NUL", async () => {
  const path = resolveGrantsStorePath(root)
  await addGrant(path, identity, label, ["ProgramFiles(x86)", "odd-name"])
  expect((await read(path)).grants[identity]?.names).toEqual(["ProgramFiles(x86)", "odd-name"])
  await expect(addGrant(path, identity, label, ["A=B"])).rejects.toThrow()
  await expect(addGrant(path, identity, label, ["A\0B"])).rejects.toThrow()
  expect((await read(path)).generation).toBe(1)
})

test("failed rename leaves no grant, temporary file or lock", async () => {
  const path = resolveGrantsStorePath(root)
  fs.mkdirSync(path)
  await expect(addGrant(path, identity, label, ["ODD_DSN"])).rejects.toThrow()
  expect((await read(path)).grants).toEqual({})
  expect(fs.readdirSync(root)).toEqual(["mcp-env-grants.json"])
})

for (const code of ["EPERM", "EACCES", "EBUSY"]) {
  test(`retries a Windows ${code} replace without repeating the grant mutation`, async () => {
    // given
    const path = resolveGrantsStorePath(root)
    await addGrant(path, identity, label, ["OLD"])
    Object.defineProperty(process, "platform", { value: "win32" })
    const error = Object.assign(new Error("synthetic open handle"), { code })
    const rename = spyOn(fsPromises, "rename").mockRejectedValueOnce(error).mockRejectedValueOnce(error)
    const delay = spyOn(timers, "setTimeout").mockResolvedValue(undefined)
    restorers.push(
      () => rename.mockRestore(),
      () => delay.mockRestore(),
    )
    // when
    const snapshot = await addGrant(path, identity, label, ["NEW"])
    // then
    expect(rename).toHaveBeenCalledTimes(3)
    expect(delay.mock.calls.map(([ms]) => ms)).toEqual([50, 100])
    expect(snapshot.generation).toBe(2)
    expect((await read(path)).grants[identity]?.names).toEqual(["NEW", "OLD"])
    expect(fs.readdirSync(root)).toEqual(["mcp-env-grants.json"])
  })
}

// A real compromise is reported after the lock is already gone, so `lose` removes it first: an unawaited removal
// raced the test's directory check and failed it under load (dev c18e142277).
function loseLockOnDemand(): { lose: () => Promise<void> } {
  const realLock = lockfile.lock
  const handle = { lose: async () => {} }
  const lock = spyOn(lockfile, "lock").mockImplementation(async (file, options) => {
    const release = await realLock(file, options)
    handle.lose = async () => {
      await release()
      options?.onCompromised?.(Object.assign(new Error("synthetic lost lock"), { code: "ECOMPROMISED" }))
    }
    return release
  })
  restorers.push(() => lock.mockRestore())
  return handle
}

test("a grant is not saved after its lock was lost", async () => {
  // given
  const path = resolveGrantsStorePath(root)
  await addGrant(path, identity, label, ["KEPT"])
  const before = fs.readFileSync(path, "utf8")
  const realLock = lockfile.lock
  const lock = spyOn(lockfile, "lock").mockImplementation(async (file, options) => {
    const release = await realLock(file, options)
    await release()
    options?.onCompromised?.(Object.assign(new Error("synthetic lost lock"), { code: "ECOMPROMISED" }))
    return async () => {}
  })
  restorers.push(() => lock.mockRestore())
  // when / then
  await expect(
    addGrant(path, declarationDigest({ command: "synthetic-other" }), label, ["NEW"]),
  ).rejects.toBeInstanceOf(GrantsLockLostError)
  expect(fs.readFileSync(path, "utf8")).toBe(before)
  expect(fs.readdirSync(root)).toEqual(["mcp-env-grants.json"])
})

// senpi#6431: the lock library removes a lock by path on release. A writer that stalled past the stale bound and was
// taken over must leave the next writer's lock in place, or a third writer could take it mid-write (the #6428 race).
test("leaves the next writer's lock in place when it was taken over before its release", async () => {
  // given: the commit rename stands in for the stall; by the time it runs, the next writer has taken the lock over
  const path = resolveGrantsStorePath(root)
  const lockDir = `${path}.lock`
  const realRename = fsPromises.rename
  const rename = spyOn(fsPromises, "rename").mockImplementationOnce(async (from, to) => {
    fs.rmSync(`${lockDir}.owner`, { force: true })
    fs.rmdirSync(lockDir)
    fs.mkdirSync(lockDir)
    fs.writeFileSync(`${lockDir}.owner`, "next-writer")
    return realRename(from, to)
  })
  restorers.push(() => rename.mockRestore())
  // when
  await addGrant(path, identity, label, ["ODD_DSN"])
  // then: the next writer's lock and its owner token are untouched
  expect(fs.statSync(lockDir).isDirectory()).toBe(true)
  expect(fs.readFileSync(`${lockDir}.owner`, "utf8")).toBe("next-writer")
})

test("a writer's own lock and owner token are both gone after a normal write", async () => {
  const path = resolveGrantsStorePath(root)
  await addGrant(path, identity, label, ["TOKEN"])
  expect(fs.readdirSync(root)).toEqual(["mcp-env-grants.json"])
})

// A failed owner-token read other than ENOENT proves nothing about who holds the lock, so neither removal path may go
// ahead on it: release keeps the lock and surfaces the error, and the exit-time removal keeps it too.
const unreadable = () => Object.assign(new Error("synthetic owner read failure"), { code: "EIO" })

function failOwnerReads(error: () => NodeJS.ErrnoException | undefined) {
  const realReadFile = fs.readFile
  const realReadFileSync = fs.readFileSync
  const readFile = spyOn(fs, "readFile").mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const failure = error()
    if (failure === undefined || !String(file).endsWith(".lock.owner"))
      return (realReadFile as (...args: unknown[]) => void)(file, ...rest)
    const callback = rest.at(-1) as (error: NodeJS.ErrnoException) => void
    queueMicrotask(() => callback(failure))
  }) as typeof fs.readFile)
  const readFileSync = spyOn(fs, "readFileSync").mockImplementation(((
    file: fs.PathOrFileDescriptor,
    ...rest: unknown[]
  ) => {
    const failure = error()
    if (failure !== undefined && String(file).endsWith(".lock.owner")) throw failure
    return (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest)
  }) as typeof fs.readFileSync)
  restorers.push(
    () => readFile.mockRestore(),
    () => readFileSync.mockRestore(),
  )
}

test("keeps the lock and surfaces the error when the owner token cannot be read at release", async () => {
  // given: the owner-token read starts failing with EIO while the writer holds the lock
  const path = resolveGrantsStorePath(root)
  const lockDir = `${path}.lock`
  const error = unreadable()
  let failure: NodeJS.ErrnoException | undefined
  failOwnerReads(() => failure)
  const realRename = fsPromises.rename
  const rename = spyOn(fsPromises, "rename").mockImplementationOnce(async (from, to) => {
    failure = error
    return realRename(from, to)
  })
  restorers.push(() => rename.mockRestore())
  // when / then
  await expect(addGrant(path, identity, label, ["ODD_DSN"])).rejects.toBe(error)
  expect(fs.statSync(lockDir).isDirectory()).toBe(true)
  expect(fs.existsSync(`${lockDir}.owner`)).toBe(true)
})

test("keeps the lock when the owner token cannot be read at exit-time removal", async () => {
  // given: the library's exit handler (rmdirSync on every held lock) runs while the owner-token read fails with EIO
  const path = resolveGrantsStorePath(root)
  const lockDir = `${path}.lock`
  const error = unreadable()
  let failure: NodeJS.ErrnoException | undefined
  failOwnerReads(() => failure)
  const realLock = lockfile.lock
  let lockFs: typeof fs | undefined
  const lock = spyOn(lockfile, "lock").mockImplementation(async (file, options) => {
    lockFs = unsafeTestValue<{ fs?: typeof fs } | undefined>(options)?.fs
    return realLock(file, options)
  })
  let exitRemoval: unknown
  let keptDuringExit = false
  const realRename = fsPromises.rename
  const rename = spyOn(fsPromises, "rename").mockImplementationOnce(async (from, to) => {
    failure = error
    try {
      lockFs?.rmdirSync(lockDir)
    } catch (thrown) {
      exitRemoval = thrown
    }
    keptDuringExit = fs.statSync(lockDir).isDirectory() && fs.existsSync(`${lockDir}.owner`)
    failure = undefined
    return realRename(from, to)
  })
  restorers.push(
    () => lock.mockRestore(),
    () => rename.mockRestore(),
  )
  // when
  await addGrant(path, identity, label, ["ODD_DSN"])
  // then
  expect(lockFs).toBeDefined()
  expect(exitRemoval).toBe(error)
  expect(keptDuringExit).toBe(true)
  expect(fs.readdirSync(root)).toEqual(["mcp-env-grants.json"])
})

// The lock is checked before EVERY replace attempt: a loss during a Windows backoff refuses the next attempt.
test("refuses the next Windows replace attempt once the lock is lost during a backoff", async () => {
  // given
  const path = resolveGrantsStorePath(root)
  await addGrant(path, identity, label, ["OLD"])
  const before = fs.readFileSync(path, "utf8")
  Object.defineProperty(process, "platform", { value: "win32" })
  const lock = loseLockOnDemand()
  const rename = spyOn(fsPromises, "rename").mockRejectedValueOnce(
    Object.assign(new Error("synthetic open handle"), { code: "EPERM" }),
  )
  const delay = spyOn(timers, "setTimeout").mockImplementation((async () => {
    await lock.lose()
  }) as unknown as typeof timers.setTimeout)
  restorers.push(
    () => rename.mockRestore(),
    () => delay.mockRestore(),
  )
  // when / then
  await expect(addGrant(path, identity, label, ["NEW"])).rejects.toBeInstanceOf(GrantsLockLostError)
  expect(rename).toHaveBeenCalledTimes(1)
  expect(fs.readFileSync(path, "utf8")).toBe(before)
  expect(fs.readdirSync(root)).toEqual(["mcp-env-grants.json"])
})

test("bounds Windows replace retries, preserves the old store and releases the lock", async () => {
  // given
  const path = resolveGrantsStorePath(root)
  await addGrant(path, identity, label, ["OLD"])
  Object.defineProperty(process, "platform", { value: "win32" })
  const error = Object.assign(new Error("synthetic open handle"), { code: "EPERM" })
  const rename = spyOn(fsPromises, "rename").mockRejectedValue(error)
  const delay = spyOn(timers, "setTimeout").mockResolvedValue(undefined)
  restorers.push(
    () => rename.mockRestore(),
    () => delay.mockRestore(),
  )
  // when / then
  await expect(addGrant(path, identity, label, ["NEW"])).rejects.toBe(error)
  expect(rename).toHaveBeenCalledTimes(6)
  expect(delay.mock.calls.map(([ms]) => ms)).toEqual([50, 100, 200, 400, 800])
  expect((await read(path)).generation).toBe(1)
  expect((await read(path)).grants[identity]?.names).toEqual(["OLD"])
  expect(fs.readdirSync(root)).toEqual(["mcp-env-grants.json"])
  rename.mockRestore()
  await addGrant(path, identity, label, ["AFTER"])
  expect((await read(path)).generation).toBe(2)
})

for (const [os, code] of [
  ["linux", "EPERM"],
  ["linux", "EACCES"],
  ["linux", "EBUSY"],
  ["win32", "ENOENT"],
]) {
  test(`does not retry ${code} on ${os}`, async () => {
    // given
    Object.defineProperty(process, "platform", { value: os })
    const error = Object.assign(new Error("synthetic rename failure"), { code })
    const rename = spyOn(fsPromises, "rename").mockRejectedValue(error)
    const delay = spyOn(timers, "setTimeout").mockResolvedValue(undefined)
    restorers.push(
      () => rename.mockRestore(),
      () => delay.mockRestore(),
    )
    // when / then
    await expect(addGrant(resolveGrantsStorePath(root), identity, label, ["NEW"])).rejects.toBe(error)
    expect(rename).toHaveBeenCalledTimes(1)
    expect(delay).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })
}

test("watches creation and atomic replacements from before the store exists", async () => {
  const path = resolveGrantsStorePath(join(root, "not-created-yet"))
  // #11653: the case once timed out waiting for real fs.watch delivery under load. Both wall-clock
  // delivery paths stay neutralized (the watcher never fires on its own, the fallback interval is
  // inert); the store's watcher callback is captured and driven by hand after each mutation, so the
  // case observes exactly the changes it makes, deterministically.
  const changeListeners: Array<() => void> = []
  const watchMock = spyOn(fs, "watch").mockImplementation(
    unsafeTestValue<typeof fs.watch>((...args: unknown[]) => {
      const listener = args.at(-1)
      if (typeof listener === "function") changeListeners.push(listener as () => void)
      return unsafeTestValue<fs.FSWatcher>({
        close() {},
        on() {
          return this
        },
      })
    }),
  )
  const interval = spyOn(globalThis, "setInterval").mockImplementation(
    unsafeTestValue<typeof setInterval>(() => unsafeTestValue<ReturnType<typeof setInterval>>({ unref() {} })),
  )
  const clear = spyOn(globalThis, "clearInterval").mockImplementation(() => {})
  restorers.push(
    () => watchMock.mockRestore(),
    () => interval.mockRestore(),
    () => clear.mockRestore(),
  )
  // Fire every registered watcher callback without draining the pool: a real watcher re-fires
  // for every later change, and the re-armed watcher stays the delivery path for the rest of the case.
  const deliverChanges = () => {
    for (const listener of changeListeners) listener()
  }
  const stream = observationStream()
  stop = await observe(path, stream.listener)
  const created = stream.next((event) => event.snapshot.generation === 1)
  await addGrant(path, identity, label, ["ODD_DSN"])
  deliverChanges()
  expect((await created).snapshot.grants[identity]?.names).toEqual(["ODD_DSN"])
  const revoked = stream.next((event) => event.snapshot.generation === 2)
  await revoke(path, identity)
  deliverChanges()
  expect((await revoked).snapshot.grants[identity]).toBeUndefined()
  const latest = stream.next((event) => event.snapshot.generation >= 4)
  await addGrant(path, identity, label, ["ODD_DSN"])
  await revoke(path, identity)
  deliverChanges()
  expect((await latest).snapshot.grants[identity]).toBeUndefined()
}, 15_000)

test("fallback reconciles skipped revoke/regrant and file recreation conservatively", async () => {
  const watch = spyOn(fs, "watch").mockImplementation(() => {
    throw new Error("synthetic unavailable watch")
  })
  let tick: () => void = () => {
    throw new Error("Fallback interval was not armed")
  }
  let intervalMs: number | undefined
  const fakeSetInterval = (callback: TimerHandler, ms?: number) => {
    tick = () => {
      if (typeof callback === "function") callback()
    }
    intervalMs = ms
    return unsafeTestValue<ReturnType<typeof setInterval>>({ unref() {} })
  }
  const interval = spyOn(globalThis, "setInterval").mockImplementation(
    unsafeTestValue<typeof setInterval>(fakeSetInterval),
  )
  const clear = spyOn(globalThis, "clearInterval").mockImplementation(() => {})
  restorers.push(
    () => watch.mockRestore(),
    () => interval.mockRestore(),
    () => clear.mockRestore(),
  )
  const path = resolveGrantsStorePath(root)
  await addGrant(path, identity, label, ["ODD_DSN"])
  const stream = observationStream()
  stop = await observe(path, stream.listener)
  expect(intervalMs).toBe(5000)
  expect(watch).toHaveBeenCalled()
  await revoke(path, identity)
  await addGrant(path, identity, label, ["ODD_DSN"])
  const skipped = stream.next((event) => event.snapshot.generation === 3)
  tick()
  expect((await skipped).conservative).toBe(true)
  fs.rmSync(path)
  await addGrant(path, identity, label, ["ODD_DSN"])
  const recreated = stream.next((event) => event.snapshot.generation === 1)
  tick()
  expect((await recreated).conservative).toBe(true)
  expect(stream.events.at(-1)?.snapshot.grants[identity]?.names).toEqual(["ODD_DSN"])
})

test("legacy store port writes exactly the shared schema and observes native writes", async () => {
  const store = createFileGrantStore(root)
  const path = resolveGrantsStorePath(root)
  const event = Promise.withResolvers<void>()
  stop = store.watch((observation) => {
    if (observation?.snapshot.generation === 2) event.resolve()
  })
  await store.add(identity, { label, names: ["Z", "A", "A"] })
  await addGrant(path, identity, label, ["B"])
  const timeout = setTimeout(() => event.reject(new Error("Shared store event did not arrive")), 10_000)
  try {
    await event.promise
    expect((await store.read()).grants[identity]?.names).toEqual(["A", "B", "Z"])
    expect(await store.list()).toEqual({ [identity]: { label, names: ["A", "B", "Z"] } })
    expect(await store.digest()).toBe(declarationDigest(await read(path)))
    await store.revoke(identity)
    expect((await read(path)).grants).toEqual({})
    expect(fs.readdirSync(root)).toEqual(["mcp-env-grants.json"])
  } finally {
    clearTimeout(timeout)
  }
}, 15_000)
