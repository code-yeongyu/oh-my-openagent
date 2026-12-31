import { afterEach, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { type FSWatcher, mkdirSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { watchPathCreated } from "./path-created-watch"

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function trackedWatcher() {
  let closeCount = 0
  return Object.assign(new EventEmitter(), {
    close: () => {
      closeCount += 1
    },
    closed: () => closeCount,
  })
}

function watcherAt(watchers: ReturnType<typeof trackedWatcher>[], index: number) {
  const watcher = watchers[index]
  if (watcher === undefined) throw new Error(`watcher ${index} was not created`)
  return watcher
}

async function missingTarget(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(root)
  return { root, target: join(root, "repo", ".git", "logs", "HEAD") }
}

test("watchPathCreated calls onCreated when the target already exists as the watch is armed", async () => {
  const { target } = await missingTarget("omo-created-existing-")
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, "0000 1111 commit\n")
  let created = 0
  let directoryWatches = 0
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    () => {
      directoryWatches += 1
      return trackedWatcher() as unknown as FSWatcher
    },
  )
  stop()
  expect(created).toBe(1)
  expect(directoryWatches).toBe(0)
})

test("watchPathCreated calls onCreated when the watched directory reports an error after the target exists", async () => {
  const { target } = await missingTarget("omo-created-error-")
  const directoryWatchers: ReturnType<typeof trackedWatcher>[] = []
  let created = 0
  const errors: unknown[] = []
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    () => {
      const watcher = trackedWatcher()
      directoryWatchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    (error) => errors.push(error),
  )
  try {
    expect(directoryWatchers).toHaveLength(1)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, "0000 1111 commit\n")
    watcherAt(directoryWatchers, 0).emit("error", new Error("watch failed"))
    expect(created).toBe(1)
    expect(errors).toEqual([])
    expect(watcherAt(directoryWatchers, 0).closed()).toBe(1)
  } finally {
    stop()
  }
})

test("watchPathCreated calls onCreated when arming its directory watch fails after the target exists", async () => {
  const { target } = await missingTarget("omo-created-arm-error-")
  let created = 0
  const errors: unknown[] = []
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    () => {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, "0000 1111 commit\n")
      throw new Error("watch failed")
    },
    (error) => errors.push(error),
  )
  stop()
  expect(created).toBe(1)
  expect(errors).toEqual([])
})

test("watchPathCreated reports a directory watch that throws while the target is still missing", async () => {
  const { target } = await missingTarget("omo-created-report-")
  const errors: unknown[] = []
  const stop = watchPathCreated(
    target,
    () => undefined,
    () => {
      throw new Error("watch failed")
    },
    (error) => errors.push(error),
  )
  stop()
  expect(errors).toHaveLength(1)
  expect(String(errors[0])).toContain("watch failed")
})

test("watchPathCreated reports a directory watch that errors while the target is still missing", async () => {
  const { target } = await missingTarget("omo-created-report-event-")
  const directoryWatchers: ReturnType<typeof trackedWatcher>[] = []
  const errors: unknown[] = []
  let created = 0
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    () => {
      const watcher = trackedWatcher()
      directoryWatchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    (error) => errors.push(error),
  )
  try {
    watcherAt(directoryWatchers, 0).emit("error", new Error("dir watch failed"))
    expect(created).toBe(0)
    expect(errors).toHaveLength(1)
  } finally {
    stop()
  }
})

test("watchPathCreated stop closes its watch and calls nothing afterwards", async () => {
  const { target } = await missingTarget("omo-created-stop-")
  const directoryWatchers: ReturnType<typeof trackedWatcher>[] = []
  const errors: unknown[] = []
  let created = 0
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    () => {
      const watcher = trackedWatcher()
      directoryWatchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    (error) => errors.push(error),
  )
  expect(directoryWatchers).toHaveLength(1)
  stop()
  expect(watcherAt(directoryWatchers, 0).closed()).toBe(1)
  watcherAt(directoryWatchers, 0).emit("error", new Error("after stop"))
  expect(created).toBe(0)
  expect(errors).toEqual([])
})

test("watchPathCreated closes a directory watch that returns after the target was already seen", async () => {
  const { target } = await missingTarget("omo-created-late-watch-")
  const directoryWatchers: ReturnType<typeof trackedWatcher>[] = []
  let created = 0
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    (_dir, _options, listener) => {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, "0000 1111 commit\n")
      listener()
      const watcher = trackedWatcher()
      directoryWatchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
  )
  expect(created).toBe(1)
  expect(directoryWatchers).toHaveLength(1)
  expect(watcherAt(directoryWatchers, 0).closed()).toBe(1)
  stop()
  expect(watcherAt(directoryWatchers, 0).closed()).toBe(1)
})
