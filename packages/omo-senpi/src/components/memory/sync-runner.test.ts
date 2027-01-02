import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, rmSync, type FSWatcher, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildIdentityPaths } from "@oh-my-opencode/memory-core"
import type {
  DeviceSync,
  EngineStatus,
  OpenDeviceSyncOptions,
  SyncSession,
} from "@oh-my-opencode/memory-core/sync-engine"

import { selectedDeviceAccountSource } from "./device-session/account-runtime-loader"
import { watchPathCreated } from "./device-session/path-created-watch"
import { SyncSessionDeferredError } from "./sync-session-deferred"
import { createDeviceSessionResolver } from "./device-session/resolver"
import {
  SYNC_CLOSE_WAIT_EXCEEDED,
  SYNC_CONFIG_INVALID,
  SYNC_IDLE_NO_DEVICE_SESSION,
  SYNC_IDLE_NOT_JOINED,
  SYNC_IDLE_TURNED_OFF,
  SYNC_SHUTDOWN_FLUSH_EXCEEDED,
  SYNC_UNAVAILABLE,
  createSyncRunner,
  watchHeadLog,
} from "./sync-runner"
import { remainingTestTime } from "../../../../../test-support/test-deadline"

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function identity() {
  const root = await mkdtemp(join(tmpdir(), "omo-sync-runner-"))
  dirs.push(root)
  const paths = buildIdentityPaths(root, "agent")
  await mkdir(join(paths.repo, ".git", "logs"), { recursive: true })
  await writeFile(join(paths.repo, ".git", "logs", "HEAD"), "")
  return paths
}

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

async function within<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 3_000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined }
const session = {} as SyncSession

function fakeOpen() {
  const opened: string[] = []
  const closed: string[] = []
  const started: string[] = []
  let commits = 0
  const open = async (o: { repoDir: string }): Promise<DeviceSync> => {
    opened.push(o.repoDir)
    return {
      engine: { start: () => started.push(o.repoDir) } as unknown as DeviceSync["engine"],
      status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
      notifyLocalCommit: () => {
        commits += 1
      },
      close: async () => {
        closed.push(o.repoDir)
      },
    }
  }
  return { open, opened, closed, started, commits: () => commits }
}

test("sessions sharing a repository share one engine, started once and closed with the last session", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const runner = createSyncRunner({
    logger,
    resolveSession: async () => session,
    open: fake.open,
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  await runner.acquire("agent", paths, { enabled: true })
  expect([fake.opened, fake.started]).toEqual([[paths.repo], [paths.repo]])
  await runner.release(paths.repo)
  expect(fake.closed).toEqual([])
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  await runner.release(paths.repo)
  expect(fake.closed).toEqual([paths.repo])
  expect(await runner.status(paths.repo)).toBeNull()
})

test("without a device session the production runner is a no-op: one typed idle line, no engine, nothing written", async () => {
  const paths = await identity()
  const lines: string[] = []
  const recording = {
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(`warn ${m}`),
    error: (m: string) => lines.push(`error ${m}`),
  }
  const runner = createSyncRunner({ logger: recording })
  await runner.acquire("agent", paths, { enabled: true })
  await runner.acquire("agent", paths, { enabled: true })
  expect(lines).toEqual([SYNC_IDLE_NO_DEVICE_SESSION])
  expect(await runner.status(paths.repo)).toBeNull()
  expect(existsSync(join(paths.repo, ".git", "omo-sync"))).toBe(false)
  await runner.release(paths.repo)
  await runner.release(paths.repo)
})

test("memory.sync.enabled false, or no signed-in device session, opens nothing", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const off = createSyncRunner({
    logger,
    resolveSession: async () => session,
    open: fake.open,
    watchHead: () => () => undefined,
  })
  await off.acquire("agent", paths, { enabled: false })
  const signedOut = createSyncRunner({
    logger,
    resolveSession: async () => null,
    open: fake.open,
    watchHead: () => () => undefined,
  })
  await signedOut.acquire("agent", paths, { enabled: true })
  expect(fake.opened).toEqual([])
  expect(await signedOut.status(paths.repo)).toBeNull()
  await signedOut.release(paths.repo)
})

test("a commit seen by the HEAD reflog watch starts a local-commit cycle, and one cycle follows arming", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  let onChange: () => void = () => undefined
  let watched = ""
  let closed = false
  const runner = createSyncRunner({
    logger,
    resolveSession: async () => session,
    open: fake.open,
    watchHead: (gitDir, listener, warn) =>
      watchHeadLog(gitDir, listener, warn, (path, _options, fire) => {
        watched = path
        onChange = fire
        return Object.assign(new EventEmitter(), {
          close: () => {
            closed = true
          },
        }) as unknown as FSWatcher
      }),
  })
  await runner.acquire("agent", paths, { enabled: true })
  expect(watched).toBe(join(paths.repo, ".git", "logs", "HEAD"))
  expect(fake.commits()).toBe(1)
  onChange()
  expect(fake.commits()).toBe(2)
  await runner.release(paths.repo)
  expect(closed).toBe(true)
})

test("watchHeadLog reports a missing reflog instead of silently never firing", () => {
  const warnings: string[] = []
  const stop = watchHeadLog(
    "/nonexistent/.git",
    () => undefined,
    (m) => warnings.push(m),
  )
  stop()
  expect(warnings).toHaveLength(1)
})

test("watchHeadLog arms a direct watch and runs a cycle when logs/HEAD appears between the two existence checks", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-appeared-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(gitDir, { recursive: true })
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    (target, onCreated, onError) => {
      mkdirSync(join(gitDir, "logs"), { recursive: true })
      writeFileSync(target, "0000 1111 commit 1\n")
      return watchPathCreated(
        target,
        onCreated,
        (path) => {
          throw new Error(`unexpected directory watch of ${path}`)
        },
        onError,
      )
    },
  )
  try {
    expect(warnings).toEqual([])
    expect(watchers).toHaveLength(1)
    expect(cycles).toBe(1)
  } finally {
    stop()
  }
  expect(watcherAt(watchers, 0).closed()).toBe(1)
})

test("watchHeadLog re-arms a direct watch and runs a cycle when the watch reports an error while the reflog exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-error-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
  )
  try {
    expect(watchers).toHaveLength(1)
    expect(cycles).toBe(0)
    watcherAt(watchers, 0).emit("error", new Error("watch failed"))
    expect(watchers).toHaveLength(2)
    expect(watcherAt(watchers, 0).closed()).toBe(1)
    expect(cycles).toBe(1)
    expect(warnings).toEqual([])
  } finally {
    stop()
  }
  expect(watcherAt(watchers, 1).closed()).toBe(1)
  watcherAt(watchers, 1).emit("change")
  watcherAt(watchers, 1).emit("error", new Error("after stop"))
  expect(cycles).toBe(1)
  expect(warnings).toEqual([])
})

test("watchHeadLog re-arms a direct watch and runs a cycle when arming fails while the reflog exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-arm-error-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let attempts = 0
  let cycles = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      attempts += 1
      if (attempts === 1) throw new Error("cannot watch yet")
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
  )
  try {
    expect(attempts).toBe(2)
    expect(watchers).toHaveLength(1)
    expect(cycles).toBe(1)
    expect(warnings).toEqual([])
  } finally {
    stop()
  }
})

test("watchHeadLog warns instead of staying silent when arming keeps failing for an existing reflog", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-arm-fail-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  let wakes = 0
  const warnings: string[] = []
  let attempts = 0
  const stop = watchHeadLog(
    gitDir,
    () => wakes++,
    (message) => warnings.push(message),
    () => {
      attempts += 1
      throw new Error("cannot watch")
    },
  )
  stop()
  expect(wakes).toBe(0)
  expect(attempts).toBe(2)
  expect(warnings).toHaveLength(1)
})

test("watchHeadLog #18345 counts the rename only once when both replacement watches fail", async () => {
  // given
  const paths = await identity()
  let rename: (() => void) | undefined
  let wakes = 0
  const warnings: string[] = []
  let attempts = 0
  const stop = watchHeadLog(
    join(paths.repo, ".git"),
    () => wakes++,
    (warning) => warnings.push(warning),
    (_path, _options, event) => {
      if (++attempts > 1) throw new Error("cannot watch")
      rename = () => event("rename")
      return trackedWatcher() as unknown as FSWatcher
    },
  )
  // when
  rename?.()
  stop()
  // then
  expect(attempts).toBe(3)
  expect(warnings).toHaveLength(1)
  expect(wakes).toBe(1)
})

test("watchHeadLog #18345 warns and wakes once when a new reflog cannot be watched", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-arm-fail-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  let wakes = 0
  const warnings: string[] = []
  let attempts = 0
  const stop = watchHeadLog(
    gitDir,
    () => wakes++,
    (message) => warnings.push(message),
    () => {
      attempts += 1
      throw new Error("cannot watch")
    },
    (target, created) => {
      writeFileSync(target, "first entry")
      created()
      return () => undefined
    },
  )
  stop()
  expect(wakes).toBe(1)
  expect(attempts).toBe(2)
  expect(warnings).toHaveLength(1)
})

test("watchHeadLog stop while waiting for logs/HEAD closes the creation watch and calls nothing afterwards", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-stop-wait-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(gitDir, { recursive: true })
  const warnings: string[] = []
  let createdStopped = 0
  let created: (() => void) | undefined
  let cycles = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    undefined,
    (_target, onCreated) => {
      created = onCreated
      return () => {
        createdStopped += 1
      }
    },
  )
  stop()
  expect(createdStopped).toBe(1)
  created?.()
  expect(cycles).toBe(0)
  expect(warnings).toEqual([])
})

test("watchHeadLog stop during error recovery closes the re-armed watch and calls nothing afterwards", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-stop-recovery-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  let stop: () => void = () => undefined
  stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
      stop()
    },
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
  )
  try {
    expect(watchers).toHaveLength(1)
    watcherAt(watchers, 0).emit("error", new Error("watch failed"))
    expect(watchers).toHaveLength(2)
    expect(watcherAt(watchers, 1).closed()).toBe(1)
    expect(cycles).toBe(1)
    expect(warnings).toEqual([])
    watcherAt(watchers, 1).emit("change")
    watcherAt(watchers, 1).emit("error", new Error("after stop"))
    expect(cycles).toBe(1)
    expect(watchers).toHaveLength(2)
    expect(warnings).toEqual([])
  } finally {
    stop()
  }
})

test("watchHeadLog arms the direct watch when the reflog appears while the creation watch is armed", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-created-during-arm-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(gitDir, { recursive: true })
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  let createdStopped = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    (target) => {
      mkdirSync(join(gitDir, "logs"), { recursive: true })
      writeFileSync(target, "0000 1111 commit 1\n")
      return () => {
        createdStopped += 1
      }
    },
  )
  try {
    expect(warnings).toEqual([])
    expect(createdStopped).toBe(1)
    expect(watchers).toHaveLength(1)
    expect(cycles).toBe(1)
  } finally {
    stop()
  }
  expect(watcherAt(watchers, 0).closed()).toBe(1)
})

test("watchHeadLog falls back to the creation watch when the reflog vanishes while its direct watch is armed", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-vanished-during-arm-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let createdWatches = 0
  const stop = watchHeadLog(
    gitDir,
    () => undefined,
    (message) => warnings.push(message),
    (path) => {
      rmSync(path)
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    () => {
      createdWatches += 1
      return () => undefined
    },
  )
  try {
    expect(warnings).toEqual([])
    expect(watcherAt(watchers, 0).closed()).toBe(1)
    expect(createdWatches).toBe(1)
  } finally {
    stop()
  }
})

test("watchHeadLog bounds a reflog that keeps vanishing before the direct watch arms", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-rearm-catch-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(gitDir, { recursive: true })
  const warnings: string[] = []
  let attempts = 0
  const stop = watchHeadLog(
    gitDir,
    () => undefined,
    (message) => warnings.push(message),
    (path) => {
      attempts += 1
      rmSync(path, { force: true })
      throw new Error("the reflog vanished")
    },
    (target, onCreated) => {
      mkdirSync(join(gitDir, "logs"), { recursive: true })
      writeFileSync(target, "0000 1111 commit 1\n")
      onCreated()
      return () => undefined
    },
  )
  stop()
  expect(attempts).toBeGreaterThan(1)
  expect(attempts).toBeLessThan(10)
  expect(warnings).toHaveLength(1)
})

test("watchHeadLog bounds a reflog that keeps vanishing while the direct watch is armed", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-rearm-vanish-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  let attempts = 0
  let createdWatches = 0
  const stop = watchHeadLog(
    gitDir,
    () => undefined,
    (message) => warnings.push(message),
    (path) => {
      attempts += 1
      rmSync(path, { force: true })
      return trackedWatcher() as unknown as FSWatcher
    },
    (target, onCreated) => {
      createdWatches += 1
      mkdirSync(join(gitDir, "logs"), { recursive: true })
      writeFileSync(target, "0000 1111 commit 1\n")
      onCreated()
      return () => undefined
    },
  )
  stop()
  expect(attempts).toBeGreaterThan(1)
  expect(attempts).toBeLessThan(10)
  expect(createdWatches).toBeGreaterThan(1)
  expect(warnings).toHaveLength(1)
})

test("watchHeadLog re-arms directly when arming fails for an existing reflog instead of waiting for creation", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-rearm-existing-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let attempts = 0
  let cycles = 0
  let createdWatches = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      attempts += 1
      if (attempts === 1) throw new Error("cannot watch yet")
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    () => {
      createdWatches += 1
      return () => undefined
    },
  )
  try {
    expect(attempts).toBe(2)
    expect(watchers).toHaveLength(1)
    expect(cycles).toBe(1)
    expect(createdWatches).toBe(0)
    expect(warnings).toEqual([])
  } finally {
    stop()
  }
})

test("watchHeadLog re-arms directly when the watch errors for an existing reflog instead of waiting for creation", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-error-existing-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  let createdWatches = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    () => {
      createdWatches += 1
      return () => undefined
    },
  )
  try {
    expect(watchers).toHaveLength(1)
    watcherAt(watchers, 0).emit("error", new Error("watch failed"))
    expect(watchers).toHaveLength(2)
    expect(watcherAt(watchers, 0).closed()).toBe(1)
    expect(cycles).toBe(1)
    expect(createdWatches).toBe(0)
    expect(warnings).toEqual([])
  } finally {
    stop()
  }
})

test("a missing sync sidecar leaves the runner idle with a typed sync-unavailable status, not a crash", async () => {
  const paths = await identity()
  const warned: { message: string; code: unknown }[] = []
  const errors: string[] = []
  const missing = Object.assign(new Error("Cannot find module '#omo-memory-sync-runtime'"), {
    code: "ERR_MODULE_NOT_FOUND",
  })
  const runner = createSyncRunner({
    logger: {
      info: () => undefined,
      warn: (message: string, meta?: Record<string, unknown>) => warned.push({ message, code: meta?.code }),
      error: (message: string) => errors.push(message),
    },
    resolveSession: async () => session,
    loadRuntime: async () => {
      throw missing
    },
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  const status = await runner.status(paths.repo)
  expect(status?.kind).toBe(SYNC_UNAVAILABLE)
  expect(status !== null && "reason" in status ? status.reason : "").toContain("#omo-memory-sync-runtime")
  expect(warned.map((w) => w.code)).toEqual([SYNC_UNAVAILABLE])
  expect(errors).toEqual([])
  await runner.release(paths.repo)
})

test("an unloadable device account sidecar reports sync-unavailable with its reason, like the engine sidecar", async () => {
  const paths = await identity()
  const warned: { message: string; code: unknown }[] = []
  const errors: string[] = []
  const missing = Object.assign(new Error("Cannot find module '#omo-device-account-runtime'"), {
    code: "ERR_MODULE_NOT_FOUND",
  })
  const runner = createSyncRunner({
    logger: {
      info: () => undefined,
      warn: (message: string, meta?: Record<string, unknown>) => warned.push({ message, code: meta?.code }),
      error: (message: string) => errors.push(message),
    },
    resolveSession: createDeviceSessionResolver({
      source: selectedDeviceAccountSource({ env: {} }, async () => {
        throw missing
      }),
      pinDir: join(paths.runtime, "pins"),
      loadRuntime: () => Promise.reject(new Error("the engine sidecar is not reached when the account cannot load")),
    }),
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  const status = await runner.status(paths.repo)
  expect(status?.kind).toBe(SYNC_UNAVAILABLE)
  expect(status !== null && "reason" in status ? status.reason : "").toContain("#omo-device-account-runtime")
  expect(warned.map((w) => w.code)).toEqual([SYNC_UNAVAILABLE])
  expect(errors).toEqual([])
  await runner.release(paths.repo)
})

test("an invalid OMO_SERVICE_API_URL is reported as a configuration error naming the variable, not as an unavailable sidecar", async () => {
  const paths = await identity()
  const warned: unknown[] = []
  const errors: { message: string; code: unknown; variable: unknown }[] = []
  const runner = createSyncRunner({
    logger: {
      info: () => undefined,
      warn: (_message: string, meta?: Record<string, unknown>) => warned.push(meta?.code),
      error: (message: string, meta?: Record<string, unknown>) =>
        errors.push({ message, code: meta?.code, variable: meta?.variable }),
    },
    resolveSession: createDeviceSessionResolver({
      source: selectedDeviceAccountSource({ env: { OMO_SERVICE_API_URL: "not a url" } }),
      pinDir: join(paths.runtime, "pins"),
      loadRuntime: () =>
        Promise.reject(new Error("the engine sidecar is not reached when the account cannot be built")),
    }),
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  const status = await runner.status(paths.repo)
  expect(status?.kind).toBe(SYNC_CONFIG_INVALID)
  expect(status !== null && "variable" in status ? status.variable : undefined).toBe("OMO_SERVICE_API_URL")
  expect(warned).toEqual([])
  expect(errors).toHaveLength(1)
  expect(errors[0]?.code).toBe(SYNC_CONFIG_INVALID)
  expect(errors[0]?.variable).toBe("OMO_SERVICE_API_URL")
  expect(errors[0]?.message).toContain("OMO_SERVICE_API_URL")
  expect(errors[0]?.message).not.toContain("sidecar")
  await runner.release(paths.repo)
})

test("a release followed at once by an acquire of the same repo waits for the close and keeps sync running", async () => {
  const paths = await identity()
  let leased = false
  const infos: string[] = []
  let started = 0
  const open = async (): Promise<DeviceSync | null> => {
    if (leased) return null
    leased = true
    return {
      engine: {
        start: () => {
          started += 1
        },
      } as unknown as DeviceSync["engine"],
      status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
      notifyLocalCommit: () => undefined,
      close: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        leased = false
      },
    }
  }
  const runner = createSyncRunner({
    logger: { info: (m: string) => infos.push(m), warn: () => undefined, error: () => undefined },
    resolveSession: async () => session,
    open,
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  void runner.release(paths.repo)
  await runner.acquire("agent", paths, { enabled: true })
  expect(started).toBe(2)
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  expect(infos.filter((m) => m.includes("another OmO process"))).toEqual([])
  await runner.release(paths.repo)
})

test("an acquire waiting on a close that never finishes gives up after the bound with a clear error", async () => {
  const paths = await identity()
  const errors: { message: string; code: unknown }[] = []
  let opens = 0
  const runner = createSyncRunner({
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: (message: string, meta?: Record<string, unknown>) => errors.push({ message, code: meta?.code }),
    },
    resolveSession: async () => session,
    open: async (): Promise<DeviceSync | null> => {
      opens += 1
      return {
        engine: { start: () => undefined } as unknown as DeviceSync["engine"],
        status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
        notifyLocalCommit: () => undefined,
        close: () => new Promise<void>(() => undefined),
      }
    },
    watchHead: () => () => undefined,
    closeWaitMs: 30,
  })
  await runner.acquire("agent", paths, { enabled: true })
  void runner.release(paths.repo)
  await runner.acquire("agent", paths, { enabled: true })
  expect(errors.map((e) => e.code)).toEqual([SYNC_CLOSE_WAIT_EXCEEDED])
  expect(errors[0]?.message).toContain("did not close")
  expect(opens).toBe(2)
})

test("#given the last session releases #when its engine closes #then the close uploads unpushed local commits first (#15646)", async () => {
  const paths = await identity()
  const closes: unknown[] = []
  const runner = createSyncRunner({
    logger,
    resolveSession: async () => session,
    open: async (): Promise<DeviceSync> => ({
      engine: { start: () => undefined } as unknown as DeviceSync["engine"],
      status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
      notifyLocalCommit: () => undefined,
      close: async (options) => {
        closes.push(options)
      },
    }),
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  await runner.release(paths.repo)
  expect(closes).toEqual([{ flushLocal: true }])
})

test("#given a shutdown bound #when the engine is still uploading at the bound #then the release returns with a typed warning and the upload keeps the repo closing (#15646)", async () => {
  const paths = await identity()
  const warnings: unknown[] = []
  const fired: (() => void)[] = []
  let finishClose: () => void = () => undefined
  const runner = createSyncRunner({
    logger: { ...logger, warn: (_message: string, meta?: Record<string, unknown>) => warnings.push(meta?.code) },
    resolveSession: async () => session,
    open: async (): Promise<DeviceSync> => ({
      engine: { start: () => undefined } as unknown as DeviceSync["engine"],
      status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
      notifyLocalCommit: () => undefined,
      close: () =>
        new Promise<void>((resolve) => {
          finishClose = resolve
        }),
    }),
    watchHead: () => () => undefined,
    timers: {
      setTimeout: (run) => {
        fired.push(run)
        return 0 as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: () => undefined,
    },
  })
  await runner.acquire("agent", paths, { enabled: true })
  const armedBefore = fired.length
  const released = runner.release(paths.repo, { flushWithinMs: 1_500 })
  expect(fired).toHaveLength(armedBefore + 1)
  fired.at(-1)?.()
  await released
  expect(warnings).toContain(SYNC_SHUTDOWN_FLUSH_EXCEEDED)
  const reacquired = runner.acquire("agent", paths, { enabled: true })
  expect(fired).toHaveLength(armedBefore + 2)
  finishClose()
  await reacquired
})

test("the runner answers device names from the session its resolver returned, and nothing before a session exists", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const runner = createSyncRunner({
    logger,
    resolveSession: async () => ({
      ...session,
      deviceName: (principal: string) => (principal === "device:dev-mini" ? "Mac mini" : undefined),
    }),
    open: fake.open,
    watchHead: () => () => undefined,
  })
  expect(runner.deviceName("device:dev-mini")).toBeUndefined()
  await runner.acquire("agent", paths, { enabled: true })
  expect(runner.deviceName("device:dev-mini")).toBe("Mac mini")
  expect(runner.deviceName("device:other")).toBeUndefined()
  await runner.release(paths.repo)
})

test("a running engine whose device signs out (or is revoked) closes and leaves the runner idle", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const lines: string[] = []
  let wentIdle: () => void = () => undefined
  const idle = new Promise<void>((resolve) => {
    wentIdle = resolve
  })
  const recording = {
    info: (m: string) => {
      lines.push(m)
      if (m === SYNC_IDLE_NO_DEVICE_SESSION) wentIdle()
    },
    warn: () => undefined,
    error: () => undefined,
  }
  let endSignIn: () => void = () => undefined
  const runner = createSyncRunner({
    logger: recording,
    resolveSession: async () => ({
      ...session,
      onEnded: (notify) => {
        endSignIn = notify
        return () => undefined
      },
    }),
    open: fake.open,
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  expect(fake.opened).toEqual([paths.repo])
  endSignIn()
  await Promise.race([
    idle,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("waited out the test budget for the runner to go idle after sign-out")),
        remainingTestTime(),
      ),
    ),
  ])
  expect(fake.closed).toEqual([paths.repo])
  expect(await runner.status(paths.repo)).toBeNull()
  expect(lines).toEqual([SYNC_IDLE_NO_DEVICE_SESSION])
  await runner.release(paths.repo)
  expect(fake.closed).toEqual([paths.repo])
})

test("the runner reports a status change with the repository it belongs to (omo #10637 review L2)", async () => {
  const paths = await identity()
  let forwarded: (() => void) | undefined
  const changed: string[] = []
  const runner = createSyncRunner({
    logger,
    resolveSession: async () => session,
    onStatusChange: (repo) => changed.push(repo),
    open: async (o) => {
      forwarded = o.onStatusChange
      return {
        engine: { start: () => undefined } as unknown as DeviceSync["engine"],
        status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
        notifyLocalCommit: () => undefined,
        close: async () => undefined,
      }
    },
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  forwarded?.()
  expect(changed).toEqual([paths.repo])
  await runner.release(paths.repo)
})

test("a failed sync cycle the engine logs at warn reaches the logger's warn; routine engine lines stay at info (#13635)", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const lines: string[] = []
  let engineLog: OpenDeviceSyncOptions["log"]
  const runner = createSyncRunner({
    logger: {
      info: (message: string) => lines.push(`info ${message}`),
      warn: (message: string) => lines.push(`warn ${message}`),
      error: () => undefined,
    },
    resolveSession: async () => session,
    open: async (options) => {
      engineLog = options.log
      return fake.open(options)
    },
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })

  engineLog?.("sync cycle failed during push: SyncHttpError", "warn")
  engineLog?.("sync: journal retired")

  expect(lines).toContain("warn sync cycle failed during push: SyncHttpError")
  expect(lines).toContain("info sync: journal retired")
})

test("#given an engine idled by a turn-off #when sessions open before and after another OmO process turns sync on again #then the first one after it starts one fresh engine", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const lines: string[] = []
  let off = false
  const runner = createSyncRunner({
    logger: { ...logger, info: (line: string) => lines.push(line) },
    resolveSession: async () => (off ? { idle: "sync_off" } : { ...session, turnedOff: async () => off }),
    open: fake.open,
    watchHead: () => () => undefined,
  })
  const bind = () => runner.acquire("agent", paths, { enabled: true })
  await bind()
  off = true
  await runner.idleTurnedOff()

  await bind()
  expect(await runner.status(paths.repo)).toBeNull()
  expect(fake.opened).toEqual([paths.repo])
  expect(lines).toEqual([SYNC_IDLE_TURNED_OFF])

  off = false
  await bind()
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  await bind()
  expect(fake.opened).toEqual([paths.repo, paths.repo])
  expect(fake.closed).toEqual([paths.repo])
  for (let session = 0; session < 4; session += 1) await runner.release(paths.repo)
  expect(fake.closed).toEqual([paths.repo, paths.repo])
})

test("#given a start that is told sync is off #when another session opened before the answer and sync is on again #then that session starts the engine", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const firstAnswer = Promise.withResolvers<{ readonly idle: string }>()
  const answers: Promise<{ readonly idle: string } | SyncSession>[] = [firstAnswer.promise, Promise.resolve(session)]
  const runner = createSyncRunner({
    logger,
    resolveSession: async () => (await answers.shift()) ?? null,
    open: fake.open,
    watchHead: () => () => undefined,
  })
  const binds = [1, 2].map(() => runner.acquire("agent", paths, { enabled: true }))
  firstAnswer.resolve({ idle: "sync_off" })
  await Promise.all(binds)
  expect(fake.opened).toEqual([paths.repo])
  expect(answers).toEqual([])
  await runner.release(paths.repo)
  await runner.release(paths.repo)
  expect(fake.closed).toEqual([paths.repo])
})

/** A device with one running engine whose sync switch the test can turn off, as `omo sync disable` would. */
async function switchableDevice(onStatusChange?: (repo: string) => void) {
  const paths = await identity()
  let off = false
  const closed: string[] = []
  const lines: string[] = []
  const engineChanges: (() => void)[] = []
  const engineRefusals: (() => void)[] = []
  const runner = createSyncRunner({
    logger: { info: (m: string) => lines.push(m), warn: () => undefined, error: () => undefined },
    resolveSession: async () => ({ ...session, turnedOff: async () => off }),
    open: async (o: OpenDeviceSyncOptions): Promise<DeviceSync> => {
      if (o.onStatusChange !== undefined) engineChanges.push(o.onStatusChange)
      if (o.onServiceRefused !== undefined) engineRefusals.push(o.onServiceRefused)
      return {
        engine: { start: () => undefined } as unknown as DeviceSync["engine"],
        status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
        notifyLocalCommit: () => undefined,
        close: async () => {
          closed.push(o.repoDir)
        },
      }
    },
    watchHead: () => () => undefined,
    ...(onStatusChange === undefined ? {} : { onStatusChange }),
  })
  await runner.acquire("agent", paths, { enabled: true })
  return {
    paths,
    runner,
    closed,
    lines,
    turnOff: () => {
      off = true
    },
    turnOn: () => {
      off = false
    },
    engineStatusChanged: () => {
      for (const changed of engineChanges) changed()
    },
    engineRefused: () => {
      for (const refused of engineRefusals) refused()
    },
  }
}

test("#given a running engine already showing a refusal #when the service refuses it again after another OmO process turned this device off #then it goes idle and that is reported (#14150)", async () => {
  const reported = Promise.withResolvers<string>()
  const d = await switchableDevice((repo) => reported.resolve(repo))
  d.turnOff()
  d.engineRefused()
  expect(await reported.promise).toBe(d.paths.repo)
  expect(d.closed).toEqual([d.paths.repo])
  expect(await d.runner.status(d.paths.repo)).toBeNull()
  await d.runner.release(d.paths.repo)
})

test("#given a turned-off device whose engine reports a status change and a refusal for the same cycle #when both arrive #then the engine closes once", async () => {
  const reported: string[] = []
  const both = Promise.withResolvers<void>()
  const d = await switchableDevice((repo) => {
    reported.push(repo)
    if (reported.length === 2) both.resolve()
  })
  d.turnOff()
  d.engineStatusChanged()
  d.engineRefused()
  await both.promise
  expect(d.closed).toEqual([d.paths.repo])
  await d.runner.release(d.paths.repo)
})

test("#given a running engine #when this device's sync is turned off and the runner is told #then the engine closes, the repo reads as not syncing and its session still releases", async () => {
  const d = await switchableDevice()
  d.turnOff()
  await d.runner.idleTurnedOff()
  expect(d.closed).toEqual([d.paths.repo])
  expect(await d.runner.status(d.paths.repo)).toBeNull()
  expect(d.lines).toEqual([SYNC_IDLE_TURNED_OFF])
  await d.runner.release(d.paths.repo)
  expect(d.closed).toEqual([d.paths.repo])
})

test("#given a running engine whose switch is still on #when the runner is told to idle turned-off devices #then the engine keeps running", async () => {
  const d = await switchableDevice()
  await d.runner.idleTurnedOff()
  expect(d.closed).toEqual([])
  expect(await d.runner.status(d.paths.repo)).toEqual({ kind: "never_synced" })
  await d.runner.release(d.paths.repo)
})

test("#given a running engine #when its status changes after another OmO process turned this device off #then it goes idle before the change is reported", async () => {
  const reported = Promise.withResolvers<string>()
  const d = await switchableDevice((repo) => reported.resolve(repo))
  d.turnOff()
  d.engineStatusChanged()
  expect(await reported.promise).toBe(d.paths.repo)
  expect(d.closed).toEqual([d.paths.repo])
  expect(await d.runner.status(d.paths.repo)).toBeNull()
  await d.runner.release(d.paths.repo)
})

test("#given a running engine whose switch is on #when its status changes #then it keeps running and the change is reported", async () => {
  const reported = Promise.withResolvers<string>()
  const d = await switchableDevice((repo) => reported.resolve(repo))
  d.engineStatusChanged()
  expect(await reported.promise).toBe(d.paths.repo)
  expect(d.closed).toEqual([])
  expect(await d.runner.status(d.paths.repo)).toEqual({ kind: "never_synced" })
  await d.runner.release(d.paths.repo)
})

test.each([
  ["sync_off", SYNC_IDLE_TURNED_OFF],
  ["no_pin", SYNC_IDLE_NOT_JOINED],
] as const)(
  "#given a session resolver that answers idle for %s #when a session binds #then the runner logs why in that reason's own words",
  async (reason, line) => {
    const paths = await identity()
    const lines: string[] = []
    const runner = createSyncRunner({
      logger: { info: (m: string) => lines.push(m), warn: () => undefined, error: () => undefined },
      resolveSession: async () => ({ idle: reason }),
    })
    await runner.acquire("agent", paths, { enabled: true })
    expect(lines).toEqual([line])
    expect(await runner.status(paths.repo)).toBeNull()
    await runner.release(paths.repo)
  },
)

test("#given a running engine #when the runner idles it because this device was turned off #then the change is reported for its repo, and a device still on reports nothing", async () => {
  const reported: string[] = []
  const d = await switchableDevice((repo) => reported.push(repo))
  await d.runner.idleTurnedOff()
  expect(reported).toEqual([])
  d.turnOff()
  await d.runner.idleTurnedOff()
  expect(reported).toEqual([d.paths.repo])
  // Already idle: a second call closes nothing and reports nothing.
  await d.runner.idleTurnedOff()
  expect(reported).toEqual([d.paths.repo])
  expect(d.closed).toEqual([d.paths.repo])
  await d.runner.release(d.paths.repo)
})

test("#given an engine idled because this device was turned off #when sync is turned on again and the runner resumes #then a fresh engine runs for the still-held repo and the change is reported", async () => {
  const reported: string[] = []
  const d = await switchableDevice((repo) => reported.push(repo))
  d.turnOff()
  await d.runner.idleTurnedOff()
  expect(await d.runner.status(d.paths.repo)).toBeNull()
  d.turnOn()
  await d.runner.resumeIdle()
  expect(await d.runner.status(d.paths.repo)).toEqual({ kind: "never_synced" })
  expect(reported).toEqual([d.paths.repo, d.paths.repo])
  // A running engine is left alone: resuming again opens nothing new.
  await d.runner.resumeIdle()
  expect(reported).toEqual([d.paths.repo, d.paths.repo])
  await d.runner.release(d.paths.repo)
  expect(d.closed).toEqual([d.paths.repo, d.paths.repo])
})

test("#given a held repo whose device is still off #when the runner resumes #then it stays idle and reports nothing", async () => {
  const reported: string[] = []
  const paths = await identity()
  const runner = createSyncRunner({
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    resolveSession: async () => ({ idle: "sync_off" }),
    onStatusChange: (repo) => reported.push(repo),
  })
  await runner.acquire("agent", paths, { enabled: true })
  await runner.resumeIdle()
  expect(await runner.status(paths.repo)).toBeNull()
  expect(reported).toEqual([])
  await runner.release(paths.repo)
})

/** The runner's timers held until the test fires them by delay, so no test waits on real time. */
function manualTimers() {
  const armed: { ms: number; run: (() => void) | null }[] = []
  return {
    timers: {
      setTimeout: (run: () => void, ms: number) => {
        armed.push({ ms, run })
        return armed.length as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: (handle: ReturnType<typeof setTimeout> | undefined) => {
        const entry = handle === undefined ? undefined : armed[Number(handle) - 1]
        if (entry !== undefined) entry.run = null
      },
    },
    armed: (ms: number) => armed.filter((t) => t.ms === ms && t.run !== null).length,
    fire: (ms: number) => {
      for (const t of armed.filter((entry) => entry.ms === ms && entry.run !== null)) {
        const run = t.run
        t.run = null
        run?.()
      }
    },
  }
}

test("#given an engine whose turn-off close is still pending #when sync is turned on again #then the resumed engine opens only after that close (#14148 L1)", async () => {
  const paths = await identity()
  let off = false
  let opens = 0
  const secondOpen = Promise.withResolvers<"opened">()
  const closeWaitArmed = Promise.withResolvers<"waiting">()
  const close = Promise.withResolvers<void>()
  const closeStarted = Promise.withResolvers<void>()
  const runner = createSyncRunner({
    logger,
    resolveSession: async () => ({ ...session, turnedOff: async () => off }),
    open: async (): Promise<DeviceSync> => {
      opens += 1
      if (opens === 2) secondOpen.resolve("opened")
      return {
        engine: { start: () => undefined } as unknown as DeviceSync["engine"],
        status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
        notifyLocalCommit: () => undefined,
        close: () => {
          closeStarted.resolve()
          return close.promise
        },
      }
    },
    watchHead: () => () => undefined,
    closeWaitMs: 7_000,
    timers: {
      setTimeout: (_run, ms) => {
        if (ms === 7_000) closeWaitArmed.resolve("waiting")
        return 0 as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: () => undefined,
    },
  })
  await runner.acquire("agent", paths, { enabled: true })
  off = true
  const idled = runner.idleTurnedOff()
  await closeStarted.promise
  off = false
  const resumed = runner.resumeIdle()
  expect(await Promise.race([secondOpen.promise, closeWaitArmed.promise])).toBe("waiting")
  expect(opens).toBe(1)
  close.resolve()
  await Promise.all([idled, resumed])
  expect(opens).toBe(2)
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
})

test("#given a held repo waiting on its own deferred retry #when sync is turned on again #then resumeIdle leaves it to that retry (#14148 L2)", async () => {
  const paths = await identity()
  const clock = manualTimers()
  let reads = 0
  const runner = createSyncRunner({
    logger,
    resolveSession: async () => {
      reads += 1
      throw new SyncSessionDeferredError("the memory repository has no first commit yet.", undefined)
    },
    watchHead: () => () => undefined,
    deferredRetryMs: 15_000,
    timers: clock.timers,
  })
  await runner.acquire("agent", paths, { enabled: true })
  expect(clock.armed(15_000)).toBe(1)
  await runner.resumeIdle()
  expect(reads).toBe(1)
  expect(clock.armed(15_000)).toBe(1)
  clock.fire(15_000)
  expect(reads).toBe(2)
})

test("#given a start replaced at its deadline whose replacement runs #when the device is turned off and on again #then resumeIdle relaunches the repo (#14148 review L1)", async () => {
  const paths = await identity()
  const clock = manualTimers()
  let off = false
  let reads = 0
  const opened: string[] = []
  const runner = createSyncRunner({
    logger,
    resolveSession: async () => {
      reads += 1
      if (reads === 1) return new Promise<never>(() => undefined)
      return { ...session, turnedOff: async () => off }
    },
    open: async (o: OpenDeviceSyncOptions): Promise<DeviceSync> => {
      opened.push(o.repoDir)
      return {
        engine: { start: () => undefined } as unknown as DeviceSync["engine"],
        status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
        notifyLocalCommit: () => undefined,
        close: async () => undefined,
      }
    },
    watchHead: () => () => undefined,
    startPassDeadlineMs: 1_000,
    deferredRetryMs: 2_000,
    timers: clock.timers,
  })
  const acquired = runner.acquire("agent", paths, { enabled: true })
  clock.fire(1_000)
  await acquired
  clock.fire(2_000)
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  off = true
  await runner.idleTurnedOff()
  expect(await runner.status(paths.repo)).toBeNull()
  off = false
  await runner.resumeIdle()
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  expect(opened).toEqual([paths.repo, paths.repo])
})

// #16582 F9: the desktop account's signal lives as long as the account and is reused by every start; each engine's
// sign-in-ended listener must leave it when that engine stops, not only when the account ends.
test("#given one desktop account kept across engines #when three engines start and release #then the account's signal holds no listener of theirs", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const lifetime = new AbortController()
  const signal = lifetime.signal
  let listening = 0
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    listening += 1
    add(...args)
  }) as AbortSignal["addEventListener"]
  signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    listening -= 1
    remove(...args)
  }) as AbortSignal["removeEventListener"]
  const account = {
    kind: "desktop",
    descriptor: { accountId: "acct", serviceDeviceId: "dev" },
    signal,
    isCurrent: async () => true,
  }
  const runner = createSyncRunner({
    logger,
    resolveSession: createDeviceSessionResolver({
      source: async () => account as never,
      pinDir: join(paths.runtime, "pins"),
      loadRuntime: async () =>
        ({
          openAccountSession: async () => ({ ok: true, session }),
          repoHasCommit: () => true,
          resolveSpace: () => ({ spaceId: "00", legacySpaceId: null }),
          listRemotes: () => [],
          GitSpaceConfig: class {},
          isDeviceSyncOff: async () => false,
        }) as never,
    }),
    open: fake.open,
    watchHead: () => () => undefined,
  })
  for (let i = 0; i < 3; i++) {
    await runner.acquire("agent", paths, { enabled: true })
    await runner.release(paths.repo)
  }
  expect(fake.closed).toEqual([paths.repo, paths.repo, paths.repo])
  expect(listening).toBe(0)
})

test("#17183: watchHeadLog arms before logs/HEAD exists and notices real git commits", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-17183-"))
  dirs.push(root)
  const repo = join(root, "repo")
  const gitDir = join(repo, ".git")
  expect(spawnSync("git", ["init", "-q", "--template=", repo]).status).toBe(0)
  expect(existsSync(join(gitDir, "logs", "HEAD"))).toBe(false)
  const warnings: string[] = []
  let hits = 0
  const firstHit = Promise.withResolvers<void>()
  const secondHit = Promise.withResolvers<void>()
  let secondCommitStarted = false
  const commit = (file: string, message: string): void => {
    writeFileSync(join(repo, file), `${message}\n`)
    expect(spawnSync("git", ["-C", repo, "add", file]).status).toBe(0)
    expect(
      spawnSync("git", [
        "-C",
        repo,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "commit",
        "-q",
        "-m",
        message,
      ]).status,
    ).toBe(0)
  }
  const stop = watchHeadLog(
    gitDir,
    () => {
      hits += 1
      if (hits === 1) {
        firstHit.resolve()
        // A real commit that lands right after the reflog appears must be noticed too.
        secondCommitStarted = true
        commit("second.txt", "second commit")
      } else if (secondCommitStarted) {
        secondHit.resolve()
      }
    },
    (m) => warnings.push(m),
  )
  try {
    expect(warnings).toEqual([])
    commit("first.txt", "first commit")
    await within(firstHit.promise, "first commit watch did not fire")
    await within(secondHit.promise, "second commit watch did not fire")
    expect(hits).toBeGreaterThanOrEqual(2)
  } finally {
    stop()
  }
})
