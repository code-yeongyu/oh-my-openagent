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

function manualTimers() {
  let nextId = 1
  const pending = new Map<number, () => void>()
  const cleared: number[] = []
  let unrefs = 0
  return {
    options: {
      setTimeout: (run: () => void) => {
        const id = nextId++
        pending.set(id, run)
        return {
          id,
          unref: () => {
            unrefs += 1
          },
        }
      },
      clearTimeout: (handle: unknown) => {
        const id = (handle as { id?: number } | undefined)?.id
        if (id === undefined) return
        cleared.push(id)
        pending.delete(id)
      },
    },
    pending: () => pending,
    cleared: () => cleared,
    unrefs: () => unrefs,
    run: (id: number) => {
      const run = pending.get(id)
      if (run === undefined) throw new Error(`timer ${id} is not pending`)
      pending.delete(id)
      run()
    },
  }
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
    undefined,
    { fireIfPresent: true },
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

test("watchPathCreated leaves an already existing target to the caller's timer unless fireIfPresent asks for it", async () => {
  const { target } = await missingTarget("omo-created-existing-contract-")
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, "0000 1111 commit\n")
  const timers = manualTimers()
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
    undefined,
    timers.options,
  )
  stop()
  expect(created).toBe(0)
  expect(directoryWatches).toBe(0)
  expect(timers.pending().size).toBe(0)
  const asked = watchPathCreated(
    target,
    () => {
      created += 1
    },
    () => {
      directoryWatches += 1
      return trackedWatcher() as unknown as FSWatcher
    },
    undefined,
    { ...timers.options, fireIfPresent: true },
  )
  asked()
  expect(created).toBe(1)
  expect(directoryWatches).toBe(0)
})

test("watchPathCreated looks once at the state after arming when no event came", async () => {
  const { target } = await missingTarget("omo-created-late-")
  const directoryWatchers: ReturnType<typeof trackedWatcher>[] = []
  const timers = manualTimers()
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
    undefined,
    timers.options,
  )
  expect(created).toBe(0)
  expect(timers.pending().size).toBe(1)
  expect(timers.unrefs()).toBe(1)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, "0000 1111 commit\n")
  const [id] = [...timers.pending().keys()]
  expect(id).toBeDefined()
  if (id !== undefined) timers.run(id)
  expect(created).toBe(1)
  expect(watcherAt(directoryWatchers, 0).closed()).toBe(1)
  expect(timers.pending().size).toBe(0)
  stop()
})

test("watchPathCreated does not repeat the late re-check when the state has not changed", async () => {
  const { target } = await missingTarget("omo-created-late-once-")
  const timers = manualTimers()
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
    undefined,
    timers.options,
  )
  const [id] = [...timers.pending().keys()]
  expect(id).toBeDefined()
  if (id !== undefined) timers.run(id)
  expect(created).toBe(0)
  expect(directoryWatches).toBe(1)
  expect(timers.pending().size).toBe(0)
  stop()
})

test("watchPathCreated cancels the late re-check when a directory event arrives first", async () => {
  const { target } = await missingTarget("omo-created-event-first-")
  const timers = manualTimers()
  let created = 0
  let onDirectoryEvent: (() => void) | undefined
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    (_dir, _options, listener) => {
      onDirectoryEvent = listener
      return trackedWatcher() as unknown as FSWatcher
    },
    undefined,
    timers.options,
  )
  expect(timers.pending().size).toBe(1)
  const [id] = [...timers.pending().keys()]
  expect(id).toBeDefined()
  onDirectoryEvent?.()
  expect(timers.cleared()).toContain(id)
  expect(timers.pending().size).toBe(0)
  expect(created).toBe(0)
  stop()
})

test("watchPathCreated stop cancels the late re-check and ignores a stale callback", async () => {
  const { target } = await missingTarget("omo-created-stop-recheck-")
  const timers = manualTimers()
  let created = 0
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    () => trackedWatcher() as unknown as FSWatcher,
    undefined,
    timers.options,
  )
  const entry = [...timers.pending().entries()][0]
  expect(entry).toBeDefined()
  stop()
  expect(timers.cleared()).toContain(entry?.[0])
  expect(timers.pending().size).toBe(0)
  entry?.[1]()
  expect(created).toBe(0)
})

test("watchPathCreated keeps watching when the target exists before the caller is ready", async () => {
  const { target } = await missingTarget("omo-created-present-not-ready-")
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, "0000 1111 pending\n")
  const timers = manualTimers()
  let ready = false
  let created = 0
  let onDirectoryEvent: (() => void) | undefined
  const directoryWatchers: ReturnType<typeof trackedWatcher>[] = []
  const watchedDirs: string[] = []
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    (dir, _options, listener) => {
      watchedDirs.push(dir)
      onDirectoryEvent = listener
      const watcher = trackedWatcher()
      directoryWatchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    undefined,
    { ...timers.options, ready: () => ready },
  )
  try {
    expect(created).toBe(0)
    expect(directoryWatchers.length).toBeGreaterThan(0)
    expect(watchedDirs).toEqual([dirname(dirname(target))])
    expect(onDirectoryEvent).toBeDefined()
    ready = true
    onDirectoryEvent?.()
    expect(created).toBe(1)
    expect(watcherAt(directoryWatchers, directoryWatchers.length - 1).closed()).toBe(1)
  } finally {
    stop()
  }
})

test("watchPathCreated checks the caller's condition before waking on a state check", async () => {
  const { target } = await missingTarget("omo-created-ready-")
  const directoryWatchers: ReturnType<typeof trackedWatcher>[] = []
  const timers = manualTimers()
  let ready = false
  let created = 0
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    () => {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, "0000 1111 commit\n")
      const watcher = trackedWatcher()
      directoryWatchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    undefined,
    { ...timers.options, ready: () => ready },
  )
  try {
    expect(created).toBe(0)
    expect(watcherAt(directoryWatchers, 0).closed()).toBe(0)
    expect(timers.pending().size).toBe(1)
    ready = true
    const [id] = [...timers.pending().keys()]
    expect(id).toBeDefined()
    if (id !== undefined) timers.run(id)
    expect(created).toBe(1)
    expect(watcherAt(directoryWatchers, 0).closed()).toBe(1)
  } finally {
    stop()
  }
})

test("watchPathCreated notices a target created while its directory watch is being armed", async () => {
  const { target } = await missingTarget("omo-created-during-arm-")
  mkdirSync(dirname(target), { recursive: true })
  const directoryWatchers: ReturnType<typeof trackedWatcher>[] = []
  const timers = manualTimers()
  let created = 0
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    () => {
      writeFileSync(target, "0000 1111 commit\n")
      const watcher = trackedWatcher()
      directoryWatchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    undefined,
    timers.options,
  )
  expect(created).toBe(1)
  expect(watcherAt(directoryWatchers, 0).closed()).toBe(1)
  expect(timers.pending().size).toBe(0)
  stop()
})

test("watchPathCreated moves down when a level appears while its directory watch is being armed", async () => {
  const { root, target } = await missingTarget("omo-created-level-")
  const gitDir = join(root, "repo", ".git")
  mkdirSync(gitDir, { recursive: true })
  const timers = manualTimers()
  const watches: { dir: string; watcher: ReturnType<typeof trackedWatcher> }[] = []
  let created = 0
  const stop = watchPathCreated(
    target,
    () => {
      created += 1
    },
    (dir) => {
      const watcher = trackedWatcher()
      watches.push({ dir, watcher })
      if (watches.length === 1) mkdirSync(join(gitDir, "logs"))
      return watcher as unknown as FSWatcher
    },
    undefined,
    timers.options,
  )
  try {
    expect(created).toBe(0)
    expect(watches.map((entry) => entry.dir)).toEqual([gitDir, join(gitDir, "logs")])
    expect(
      watcherAt(
        watches.map((entry) => entry.watcher),
        0,
      ).closed(),
    ).toBe(1)
    expect(
      watcherAt(
        watches.map((entry) => entry.watcher),
        1,
      ).closed(),
    ).toBe(0)
    expect(timers.pending().size).toBe(1)
  } finally {
    stop()
  }
})
