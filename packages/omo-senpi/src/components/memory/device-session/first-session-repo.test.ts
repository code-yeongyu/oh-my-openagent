import { afterEach, describe, expect, jest, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { type FSWatcher, mkdirSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildIdentityPaths } from "@oh-my-opencode/memory-core"
import type { DeviceKeyring } from "@oh-my-opencode/memory-core/keyring"
import {
  openDeviceSync,
  type DeviceSync,
  type SyncSession,
  GitSpaceConfig,
  listRemotes,
  repoHasCommit,
  resolveSpace,
} from "@oh-my-opencode/memory-core/sync-engine"

import {
  createSyncRunner,
  SYNC_IDLE_NO_DEVICE_SESSION,
  SYNC_IDLE_NOT_JOINED,
  type SyncRunnerTimers,
} from "../sync-runner"
import { isSyncSessionDeferred, SyncSessionDeferredError } from "../sync-session-deferred"
import type { CliDeviceAccount, DeviceAccount } from "./account-source"
import { watchPathCreated } from "./path-created-watch"
import { createDeviceSessionResolver, type DeviceSessionRuntime } from "./resolver"

// #13486: on a newly enabled or joined device the first session starts sync before its memory repository exists
// (the repository is created at the first memory write). Writing the space binding to that repository then failed,
// and the runner logged "memory sync failed to start" once and never retried.

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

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

async function freshDevice() {
  const root = await mkdtemp(join(tmpdir(), "omo-first-session-"))
  dirs.push(root)
  return { paths: buildIdentityPaths(root, "agent"), projectDir: root }
}

function git(repo: string, ...args: string[]) {
  expect(spawnSync("git", ["-C", repo, ...args]).status).toBe(0)
}

function firstCommit(repo: string) {
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "first")
}

// Counts account-source passes: a pass reads the OS keychain and calls the account service.
function countingSource() {
  let passes = 0
  const source = async () => {
    passes++
    return signedInCli()
  }
  return { source, passes: () => passes }
}

function signedInCli(signal = new AbortController().signal): CliDeviceAccount {
  return {
    kind: "cli",
    signal,
    api: "http://127.0.0.1:9",
    accountId: "account",
    accessToken: async () => "token",
    isCurrent: async () => true,
    signedOut: async () => false,
    keyring: async () => ({}) as DeviceKeyring,
  } as unknown as CliDeviceAccount
}

function realSpaceRuntime(opened: string[]): DeviceSessionRuntime {
  return {
    GitSpaceConfig,
    listRemotes,
    repoHasCommit,
    resolveSpace,
    deviceKeyringFromMaterial: async () => ({}) as DeviceKeyring,
    isDeviceSyncOff: async () => false,
    openAccountSession: async (options) => {
      opened.push(Buffer.from(options.spaceId).toString("hex"))
      return { ok: false, reason: "not_member" } as never
    },
  }
}

describe("the first session on a new device (#13486)", () => {
  test("a resolver asked before the memory repository exists defers, and its retries ask the account nothing", async () => {
    const { paths, projectDir } = await freshDevice()
    const opened: string[] = []
    const account = countingSource()
    const resolve = createDeviceSessionResolver({
      source: account.source,
      pinDir: join(projectDir, "pins"),
      loadRuntime: async () => realSpaceRuntime(opened),
    })

    const pass = () =>
      resolve({ identity: "agent", paths, space: { profile: null, projectDir } }).then(
        () => null,
        (rejection: unknown) => rejection,
      )

    expect(isSyncSessionDeferred(await pass())).toBe(true)
    expect(isSyncSessionDeferred(await pass())).toBe(true)
    expect(opened).toEqual([])
    // Only the first pass reads the account. A retry that read it again would hit the OS keychain and the account
    // service every time; on macOS an "Allow" (not "Always Allow") answer would prompt on every retry.
    expect(account.passes()).toBe(1)
  })

  test("a repository that is initialised but has no first commit yet defers and gets no space binding", async () => {
    const { paths, projectDir } = await freshDevice()
    git(projectDir, "init", "-q", paths.repo)
    const opened: string[] = []
    const account = countingSource()
    const resolve = createDeviceSessionResolver({
      source: account.source,
      pinDir: join(projectDir, "pins"),
      loadRuntime: async () => realSpaceRuntime(opened),
    })

    const error = await resolve({ identity: "agent", paths, space: { profile: null, projectDir } }).then(
      () => null,
      (rejection: unknown) => rejection,
    )

    // The memory repo's creation writes its own config between `git init` and the first commit; a binding written in
    // that window can collide with it and stop sync for good.
    expect(isSyncSessionDeferred(error)).toBe(true)
    expect(new GitSpaceConfig(paths.repo).get("omo.sync.space")).toBeNull()
    expect(opened).toEqual([])
  })

  test("sync started before the repository exists waits, then starts once the repository is created", async () => {
    const { paths, projectDir } = await freshDevice()
    const opened: string[] = []
    const errors: string[] = []
    const warnings: string[] = []
    const account = countingSource()
    const runner = createSyncRunner({
      logger: {
        info: () => undefined,
        warn: (message) => warnings.push(message),
        error: (message) => errors.push(message),
      },
      resolveSession: createDeviceSessionResolver({
        source: account.source,
        pinDir: join(projectDir, "pins"),
        loadRuntime: async () => realSpaceRuntime(opened),
      }),
    })
    jest.useFakeTimers()
    try {
      await runner.acquire("agent", paths, { enabled: true }, { profile: null, projectDir })
      await runner.status(paths.repo)
      expect(errors).toEqual([])
      expect(warnings).toHaveLength(1)
      expect(opened).toEqual([])

      git(projectDir, "init", "-q", paths.repo)
      jest.advanceTimersByTime(15_000)
      await runner.status(paths.repo)
      expect(opened).toEqual([])
      expect(account.passes()).toBe(1)

      firstCommit(paths.repo)
      jest.advanceTimersByTime(30_000)
      await runner.status(paths.repo)

      expect(opened).toHaveLength(1)
      expect(account.passes()).toBe(2)
      expect(errors).toEqual([])
    } finally {
      jest.useRealTimers()
      await runner.release(paths.repo)
    }
  })
})

describe("a deferred start woken by the repository's first commit (#13702)", () => {
  test("#given sync deferred with its backoff at the cap #when the first memory write creates the repository #then sync starts at that commit with no timer advanced", async () => {
    const { paths, projectDir } = await freshDevice()
    const opened: string[] = []
    const sessionOpened = Promise.withResolvers<void>()
    const runtime = realSpaceRuntime(opened)
    let nextRecheck = 1
    const pendingRechecks = new Map<number, () => void>()
    const runner = createSyncRunner({
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      deferredRetryMs: 300_000,
      // No runner timer ever fires: only the commit wake (or its one late state re-check) can start sync.
      timers: { setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>, clearTimeout: () => undefined },
      resolveSession: createDeviceSessionResolver({
        source: countingSource().source,
        pinDir: join(projectDir, "pins"),
        loadRuntime: async () => ({
          ...runtime,
          openAccountSession: async (options) => {
            const outcome = await runtime.openAccountSession(options)
            sessionOpened.resolve()
            return outcome
          },
        }),
        watchFirstCommit: (repo, onCommitted, ready) =>
          watchPathCreated(
            join(repo, ".git", "logs", "HEAD"),
            onCommitted,
            () => Object.assign(new EventEmitter(), { close: () => undefined }) as unknown as FSWatcher,
            undefined,
            {
              ready,
              setTimeout: (run) => {
                const id = nextRecheck++
                pendingRechecks.set(id, run)
                return id
              },
              clearTimeout: (handle) => {
                pendingRechecks.delete(handle as number)
              },
            },
          ),
      }),
    })
    try {
      await runner.acquire("agent", paths, { enabled: true }, { profile: null, projectDir })
      expect(opened).toEqual([])
      expect(pendingRechecks.size).toBe(1)

      git(projectDir, "init", "-q", paths.repo)
      firstCommit(paths.repo)
      // Drive the one late state re-check by hand: the directory watch delivered no event (as on macOS when the event
      // falls into the instant the watch becomes active).
      for (const run of [...pendingRechecks.values()]) run()
      pendingRechecks.clear()
      await within(sessionOpened.promise, "first commit watch did not fire")

      expect(opened).toHaveLength(1)
    } finally {
      await runner.release(paths.repo)
    }
  })

  test("#given logs/HEAD appears between the commit check and the watch #when the resolver arms its watch #then the deferral is already woken for an immediate retry", async () => {
    const { paths, projectDir } = await freshDevice()
    const opened: string[] = []
    const runtime = realSpaceRuntime(opened)
    let checks = 0
    const resolve = createDeviceSessionResolver({
      source: countingSource().source,
      pinDir: join(projectDir, "pins"),
      loadRuntime: async () => ({
        ...runtime,
        repoHasCommit: () => {
          checks += 1
          // The first commit lands after the resolver read "no commit": logs/HEAD exists when the watch arms, and the
          // post-arm re-check finds the commit.
          if (checks === 2) {
            mkdirSync(join(paths.repo, ".git", "logs"), { recursive: true })
            writeFileSync(join(paths.repo, ".git", "logs", "HEAD"), "0000 1111 first commit\n")
          }
          return checks > 2
        },
      }),
    })
    const error = await resolve({ identity: "agent", paths, space: { profile: null, projectDir } }).then(
      () => null,
      (rejection: unknown) => rejection,
    )
    expect(isSyncSessionDeferred(error)).toBe(true)
    expect((error as SyncSessionDeferredError).wake?.aborted).toBe(true)
    expect(opened).toEqual([])
  })

  async function expectHalfFinishedWaitsForCommit(state: "empty-reflog" | "orphan") {
    const { paths, projectDir } = await freshDevice()
    git(projectDir, "init", "-q", paths.repo)
    if (state === "empty-reflog") {
      mkdirSync(join(paths.repo, ".git", "logs"), { recursive: true })
      writeFileSync(join(paths.repo, ".git", "logs", "HEAD"), "")
    } else {
      firstCommit(paths.repo)
      git(paths.repo, "switch", "--orphan", "orphan")
    }
    const opened: string[] = []
    const sessionOpened = Promise.withResolvers<void>()
    const account = countingSource()
    const runtime = realSpaceRuntime(opened)
    let nextTimer = 1
    const pending = new Map<number, () => void>()
    const runner = createSyncRunner({
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      deferredRetryMs: 300_000,
      timers: {
        setTimeout: (run) => {
          const id = nextTimer++
          pending.set(id, run)
          return id as unknown as ReturnType<typeof setTimeout>
        },
        clearTimeout: (handle) => {
          if (handle !== undefined) pending.delete(handle as unknown as number)
        },
      },
      resolveSession: createDeviceSessionResolver({
        source: account.source,
        pinDir: join(projectDir, "pins"),
        loadRuntime: async () => ({
          ...runtime,
          openAccountSession: async (options) => {
            const outcome = await runtime.openAccountSession(options)
            sessionOpened.resolve()
            return outcome
          },
        }),
      }),
    })
    const fireRetry = async (): Promise<void> => {
      const entry = pending.entries().next().value
      if (entry === undefined) throw new Error(`${state}: no retry timer pending`)
      pending.delete(entry[0])
      entry[1]()
      await runner.status(paths.repo)
    }
    try {
      await runner.acquire("agent", paths, { enabled: true }, { profile: null, projectDir })
      await Promise.resolve()
      expect(account.passes()).toBe(1)
      expect(opened).toEqual([])
      expect(pending.size).toBe(1)
      for (let retry = 0; retry < 3; retry++) {
        await fireRetry()
        await Promise.resolve()
        expect(account.passes()).toBe(1)
        expect(opened).toEqual([])
        expect(pending.size).toBe(1)
      }
      firstCommit(paths.repo)
      await fireRetry()
      await within(sessionOpened.promise, `${state}: commit wake did not fire`)
      expect(opened).toHaveLength(1)
      expect(account.passes()).toBe(2)
      expect(pending.size).toBe(0)
    } finally {
      await runner.release(paths.repo)
    }
  }

  test("#given an empty logs/HEAD with no commit #when sync waits #then no wake happens until the commit lands", async () => {
    await expectHalfFinishedWaitsForCommit("empty-reflog")
  })

  test("#given an orphan branch with no commit #when sync waits #then no wake happens until the commit lands", async () => {
    await expectHalfFinishedWaitsForCommit("orphan")
  })
})

// #13624: while sync waits for the repository, the account is not read again (#13486), so an account change during the
// wait reaches sync only through the account's own lifetime signal.
describe("an account change while sync waits for the memory repository (#13624)", () => {
  // `duringFirstPass` runs inside the first account read, after the account it returns was captured.
  async function waitingRunner(
    next: () => DeviceAccount | null,
    duringFirstPass?: (lifetime: AbortController) => void,
  ) {
    const { paths, projectDir } = await freshDevice()
    const lifetime = new AbortController()
    const opened: string[] = []
    const idle: { message: string; reason: unknown }[] = []
    const warnings: string[] = []
    const errors: string[] = []
    let passes = 0
    // The runner's own live timers (#14001): the process may hold others (Windows CI did), so tests count only these.
    const live = new Set<ReturnType<typeof setTimeout>>()
    const timers: SyncRunnerTimers = {
      setTimeout: (run, ms) => {
        const handle = setTimeout(() => {
          live.delete(handle)
          run()
        }, ms)
        live.add(handle)
        return handle
      },
      clearTimeout: (handle) => {
        if (handle !== undefined) live.delete(handle)
        clearTimeout(handle)
      },
    }
    const runner = createSyncRunner({
      timers,
      logger: {
        info: (message, fields) => {
          if (message === SYNC_IDLE_NO_DEVICE_SESSION || message === SYNC_IDLE_NOT_JOINED)
            idle.push({ message, reason: (fields as { reason?: unknown } | undefined)?.reason })
        },
        warn: (message) => warnings.push(message),
        error: (message) => errors.push(message),
      },
      resolveSession: createDeviceSessionResolver({
        source: async () => {
          passes++
          if (passes > 1) return next()
          const account = signedInCli(lifetime.signal)
          duringFirstPass?.(lifetime)
          return account
        },
        pinDir: join(projectDir, "pins"),
        loadRuntime: async () => realSpaceRuntime(opened),
      }),
    })
    await runner.acquire("agent", paths, { enabled: true }, { profile: null, projectDir })
    await runner.status(paths.repo)
    return {
      runner,
      paths,
      lifetime,
      opened,
      idle,
      warnings,
      errors,
      passes: () => passes,
      runnerTimers: () => live.size,
    }
  }

  test("a sign-out goes idle at the account's signal, with one account pass for the change and no retry after", async () => {
    jest.useFakeTimers()
    const sync = await waitingRunner(() => null)
    try {
      expect(sync.warnings).toHaveLength(1)
      expect(sync.passes()).toBe(1)
      sync.lifetime.abort()
      await sync.runner.status(sync.paths.repo)

      // No retry delay elapsed: the signal itself ended the wait.
      expect(sync.idle).toEqual([{ message: SYNC_IDLE_NO_DEVICE_SESSION, reason: undefined }])
      expect(sync.passes()).toBe(2)

      // Idle is final until the next bind: the wait's retry timer no longer reads the account or reports waiting.
      jest.advanceTimersByTime(3_600_000)
      await sync.runner.status(sync.paths.repo)
      expect(sync.passes()).toBe(2)
      expect(sync.warnings).toHaveLength(1)
      expect(sync.opened).toEqual([])
      expect(sync.errors).toEqual([])
    } finally {
      jest.useRealTimers()
      await sync.runner.release(sync.paths.repo)
    }
  })

  test("an account that becomes unavailable reports its reason at the account's signal", async () => {
    jest.useFakeTimers()
    const sync = await waitingRunner(() => ({ kind: "unavailable", reason: "private_channel_unavailable" }))
    try {
      expect(sync.passes()).toBe(1)
      sync.lifetime.abort()
      await sync.runner.status(sync.paths.repo)

      expect(sync.idle).toEqual([{ message: SYNC_IDLE_NOT_JOINED, reason: "private_channel_unavailable" }])
      expect(sync.passes()).toBe(2)
      jest.advanceTimersByTime(3_600_000)
      await sync.runner.status(sync.paths.repo)
      expect(sync.passes()).toBe(2)
      expect(sync.errors).toEqual([])
    } finally {
      jest.useRealTimers()
      await sync.runner.release(sync.paths.repo)
    }
  })

  test("a wait the signal ends leaves no retry timer behind", async () => {
    jest.useFakeTimers()
    const sync = await waitingRunner(() => null)
    try {
      // The waiting pass's retry delay is the one timer the runner holds.
      expect(sync.runnerTimers()).toBe(1)
      sync.lifetime.abort()
      await sync.runner.status(sync.paths.repo)

      expect(sync.idle).toEqual([{ message: SYNC_IDLE_NO_DEVICE_SESSION, reason: undefined }])
      // The retry ran at the signal, so its delay timer is gone instead of pending for up to five minutes.
      expect(sync.runnerTimers()).toBe(0)
    } finally {
      jest.useRealTimers()
      await sync.runner.release(sync.paths.repo)
    }
  })

  test("an account whose signal aborted before the wait began is read again at once, not after the retry delay", async () => {
    jest.useFakeTimers()
    const sync = await waitingRunner(
      () => null,
      (lifetime) => lifetime.abort(),
    )
    try {
      // No timer advanced: the deferral already carried an aborted signal, so no abort event is ever coming.
      expect(sync.idle).toEqual([{ message: SYNC_IDLE_NO_DEVICE_SESSION, reason: undefined }])
      expect(sync.passes()).toBe(2)
      expect(sync.warnings).toHaveLength(1)
      expect(sync.runnerTimers()).toBe(0)
      expect(sync.errors).toEqual([])
    } finally {
      jest.useRealTimers()
      await sync.runner.release(sync.paths.repo)
    }
  })
})

describe("first commit boundary (#18345)", () => {
  function offlineSession(subscribe: () => () => void): SyncSession {
    const offline = async (): Promise<never> => {
      throw new Error("offline")
    }
    const session: SyncSession = {
      space: "01".repeat(16),
      verifier: { verifyEntry: offline, verifySnapshot: offline },
      sealer: { seal: offline, limitBytes: 1024, recordBytes: () => 0 },
      transport: {
        pull: offline,
        download: offline,
        reserve: offline,
        upload: offline,
        append: offline,
        subscribe,
      },
    }
    return session
  }

  for (const stage of [
    "account",
    "runtime",
    "desktop",
    "file wake",
    "first load",
    "first join",
    "first create",
    "retry load",
    "retry join",
    "retry create",
    "retry watch setup",
    "retry watch refusal",
  ]) {
    test(`#given release during ${stage} #when the commit is readable #then the engine starts and flushes once`, async () => {
      const { paths, projectDir } = await freshDevice()
      git(projectDir, "init", "-q", "-b", "main", paths.repo)
      const committed = ["account", "runtime", "desktop"].includes(stage)
      if (committed) firstCommit(paths.repo)
      const rearming = stage.startsWith("retry watch")
      if (rearming) mkdirSync(join(paths.repo, ".git", "logs"), { recursive: true })
      const lateChecks = new Set<() => void>()
      let directoryEvent: (() => void) | undefined
      let refusals = 0
      const paused = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const pause = async (at: string) => {
        if (stage !== at) return
        paused.resolve()
        await resume.promise
      }
      const pending = new Set<() => void>()
      let wake: (() => void) | undefined
      let reads = 0,
        loads = 0,
        checks = 0,
        opened = 0,
        starts = 0,
        subscriptions = 0,
        flushes = 0,
        idle = 0
      let signedOut = false
      let pass = "first"
      const cli = signedInCli()
      const session = offlineSession(() => {
        starts++
        subscriptions++
        return () => subscriptions--
      })
      const runner = createSyncRunner({
        logger: {
          info: (line) => {
            if (line === SYNC_IDLE_NO_DEVICE_SESSION) idle++
          },
          warn: () => undefined,
          error: () => undefined,
        },
        timers: {
          setTimeout: (run) => {
            pending.add(run)
            return run as unknown as ReturnType<typeof setTimeout>
          },
          clearTimeout: (handle) => pending.delete(handle as unknown as () => void),
        },
        resolveSession: createDeviceSessionResolver({
          pinDir: join(projectDir, "pins"),
          source: async () => {
            if (signedOut) return null
            await pause(++reads === 1 ? "account" : "file wake")
            if (stage !== "desktop") return cli
            return {
              kind: "desktop",
              signal: cli.signal,
              descriptor: { accountId: "account" },
              isCurrent: async () => {
                await pause("desktop")
                return true
              },
            } as unknown as DeviceAccount
          },
          loadRuntime: async () => {
            loads++
            await pause(committed ? "runtime" : pass + " load")
            return {
              ...realSpaceRuntime([]),
              repoHasCommit: (repo) => {
                const readable = repoHasCommit(repo)
                if (++checks === 5 && rearming) {
                  // Publish after the retry's second observation but before it can install a new watch.
                  firstCommit(repo)
                }
                return readable
              },
              openAccountSession: async () => {
                opened++
                return { ok: true, session }
              },
            }
          },
          joinedRepo: {
            joined: async () => {
              await pause(pass + " join")
              return true
            },
            create: async () => pause(pass + " create"),
          },
          watchFirstCommit: (_repo, notify, ready) => {
            if (rearming)
              return watchPathCreated(
                join(paths.repo, ".git", "logs", "HEAD"),
                notify,
                (_dir, _options, event) => {
                  if (pass === "retry" && stage === "retry watch refusal") throw new Error("watch refused")
                  directoryEvent = event
                  return Object.assign(new EventEmitter(), { close: () => undefined }) as unknown as FSWatcher
                },
                () => refusals++,
                {
                  ready,
                  fireIfPresent: true,
                  nextTarget: () => join(paths.repo, ".git", "refs", "heads", "main"),
                  setTimeout: (run) => {
                    lateChecks.add(run)
                    return run
                  },
                  clearTimeout: (handle) => lateChecks.delete(handle as () => void),
                },
              )
            wake = () => {
              if (ready()) notify()
            }
            return () => {
              wake = undefined
            }
          },
        }),
        open: async (options) => {
          const device = await openDeviceSync({ ...options, clock: { now: () => 0, after: () => () => undefined } })
          if (!device) throw new Error("lease unavailable")
          return {
            ...device,
            close: async (options) => {
              if (options?.flushLocal) flushes++
              await device.close(options)
            },
          }
        },
        watchHead: () => () => undefined,
      })
      const acquire = () => runner.acquire("agent", paths, { enabled: true })
      const acquiring = acquire()
      if (stage.startsWith("retry") || stage === "file wake") {
        await acquiring
        pass = "retry"
        if (stage === "file wake") {
          firstCommit(paths.repo)
          wake?.()
        } else if (rearming) {
          const oldEvent = directoryEvent
          pending.values().next().value?.()
          await runner.status(paths.repo)
          // Events from before the new watch can only reach the old callback. Neither timer advances.
          oldEvent?.()
          await runner.status(paths.repo)
          expect(repoHasCommit(paths.repo)).toBe(true)
          expect(refusals).toBe(stage === "retry watch refusal" ? 1 : 0)
        } else pending.values().next().value?.()
      }
      if (!rearming) {
        await paused.promise
        if (!committed && stage !== "file wake") firstCommit(paths.repo)
      }
      const releasing = runner.release(paths.repo)
      resume.resolve()
      await Promise.all([acquiring, releasing])
      const idleBefore = idle
      signedOut = true
      await acquire()
      await runner.release(paths.repo)
      expect({
        opened,
        starts,
        flushes,
        subscriptions,
        idleBefore,
        idle,
        timers: pending.size,
        watching: !!wake,
      }).toEqual({
        opened: 1,
        starts: 1,
        flushes: 1,
        subscriptions: 0,
        idleBefore: 0,
        idle: 1,
        timers: 0,
        watching: false,
      })
      if (rearming) {
        expect(lateChecks.size).toBe(0)
        expect({ reads, loads, checks }).toEqual({ reads: 2, loads: 3, checks: 8 })
      } else if (stage === "file wake") expect({ reads, loads, checks }).toEqual({ reads: 2, loads: 2, checks: 6 })
      else if (stage.startsWith("retry")) expect({ reads, loads, checks }).toEqual({ reads: 2, loads: 3, checks: 7 })
      else expect({ reads, loads, checks }).toEqual({ reads: 1, loads: 1, checks: 2 })
    })
  }

  test("#given a disappearing commit #when the second Git check fails #then binding waits", async () => {
    const { paths, projectDir } = await freshDevice()
    git(projectDir, "init", "-q", paths.repo)
    let checks = 0
    const opened: string[] = []
    const resolve = createDeviceSessionResolver({
      pinDir: join(projectDir, "pins"),
      source: countingSource().source,
      loadRuntime: async () => ({ ...realSpaceRuntime(opened), repoHasCommit: () => ++checks === 1 }),
      watchFirstCommit: () => () => undefined,
    })
    const result = await resolve({ identity: "agent", paths, space: { profile: null, projectDir } }).catch(
      (error) => error,
    )
    expect(isSyncSessionDeferred(result)).toBe(true)
    expect(opened).toEqual([])
  })

  for (const timing of ["queued", "synchronous"]) {
    test(`#given a committed repository #when account abort is ${timing} in subscribe #then release frees the lease`, async () => {
      const { paths, projectDir } = await freshDevice()
      git(projectDir, "init", "-q", "-b", "main", paths.repo)
      firstCommit(paths.repo)
      const account = new AbortController()
      let subscriptions = 0
      let watches = 0
      const session = offlineSession(() => {
        subscriptions++
        if (timing === "queued") queueMicrotask(() => account.abort())
        else account.abort()
        return () => subscriptions--
      })
      const devices: DeviceSync[] = []
      const runner = createSyncRunner({
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        resolveSession: createDeviceSessionResolver({
          source: async () => (account.signal.aborted ? null : signedInCli(account.signal)),
          pinDir: join(projectDir, "pins"),
          loadRuntime: async () => ({
            ...realSpaceRuntime([]),
            openAccountSession: async () => ({ ok: true, session }),
          }),
        }),
        open: async (options) => {
          const device = await openDeviceSync({ ...options, clock: { now: () => 0, after: () => () => undefined } })
          if (device) devices.push(device)
          return device
        },
        watchHead: () => {
          watches++
          return () => watches--
        },
      })
      try {
        await runner.acquire("agent", paths, { enabled: true })
        await runner.release(paths.repo)
        const next = await openDeviceSync({
          repoDir: paths.repo,
          stateDir: join(paths.runtime, "sync-device"),
          locksDir: paths.locks,
          session,
        })
        await next?.close()
        expect({ aborted: account.signal.aborted, subscriptions, watches, reopened: !!next }).toEqual({
          aborted: true,
          subscriptions: 0,
          watches: 0,
          reopened: true,
        })
      } finally {
        if (subscriptions) await devices[0]?.close()
      }
    })
  }
})

describe("last release while waiting for the first commit (#18345)", () => {
  async function fixture(hasLog: boolean, ...responses: Array<Promise<void> | null>) {
    const { paths, projectDir } = await freshDevice()
    const { repo } = paths
    git(projectDir, "init", "-q", "-b", "main", repo)
    const log = join(repo, ".git", "logs", "HEAD")
    const branch = join(repo, ".git", "refs", "heads", "main")
    mkdirSync(join(repo, ".git", "logs"), { recursive: true })
    if (hasLog) writeFileSync(log, "")
    const events: Array<() => void> = []
    const lateChecks = new Set<() => void>()
    const timers = new Map<number, () => void>()
    let id = 0
    let watches = 0
    let checks = 0
    let reads = 0
    let passes = 0
    const opened: string[] = []
    const account = signedInCli()
    const retryWork = {
      load: async () => realSpaceRuntime(opened),
      create: async (): Promise<void> => undefined,
    }
    const resolve = createDeviceSessionResolver({
      joinedRepo: { joined: async () => true, create: () => retryWork.create() },
      pinDir: join(projectDir, "pins"),
      source: async () => {
        const response = responses[reads++]
        if (response === null) return null
        if (response) await response
        return account
      },
      loadRuntime: async () => ({
        ...(await retryWork.load()),
        repoHasCommit: (path) => {
          checks++
          return repoHasCommit(path)
        },
      }),
      watchFirstCommit: (_repo, wake, ready) =>
        watchPathCreated(
          log,
          wake,
          (_dir, _options, event) => {
            events.push(event)
            watches++
            return Object.assign(new EventEmitter(), { close: () => watches-- }) as unknown as FSWatcher
          },
          undefined,
          {
            fireIfPresent: true,
            nextTarget: () => branch,
            ready,
            setTimeout: (run) => {
              lateChecks.add(run)
              return run
            },
            clearTimeout: (handle) => lateChecks.delete(handle as () => void),
          },
        ),
    })
    const done = Array.from({ length: responses.length + 1 }, () => Promise.withResolvers<void>())
    const runner = createSyncRunner({
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      timers: {
        setTimeout: (run) => {
          timers.set(++id, run)
          return id as unknown as ReturnType<typeof setTimeout>
        },
        clearTimeout: (handle) => timers.delete(handle as unknown as number),
      },
      resolveSession: (request) => {
        passes++
        const pending = done[reads]
        const result = resolve(request)
        return pending ? result.finally(pending.resolve) : result
      },
    })
    return {
      retryWork,
      acquire: () => runner.acquire("agent", paths, { enabled: true }),
      release: () => runner.release(repo),
      drainRetry: () => {
        expect(watches).toBe(0)
        expect(lateChecks.size).toBe(0)
        expect(timers.size).toBe(1)
        const before = { passes, reads, checks }
        for (const run of [...timers.values()]) run()
        expect({ passes, reads, checks }).toEqual(before)
        expect(timers.size).toBe(0)
      },
      arms: () => events.length,
      state: () => ({ watches, timers: timers.size, reads }),
      done: (index: number) => done[index]?.promise,
      resume: () => runner.resumeIdle(),
      settled: () => runner.status(repo),
      commit: async () => {
        firstCommit(repo)
        for (const fire of [...events]) fire()
        await runner.status(repo)
        expect(opened).toHaveLength(1)
      },
      fireTimer: () => {
        const run = timers.values().next().value
        if (!run) throw new Error("expected a pending timer")
        run()
        return runner.status(repo)
      },
      afterWrite: () => {
        const before = checks
        if (!watches) expect(lateChecks.size).toBe(0)
        writeFileSync(hasLog ? branch : log, "invalid")
        for (const fire of events) fire()
        return { watches, timers: timers.size, laterChecks: checks - before, signedOut: account.signal.aborted }
      },
    }
  }

  for (const interruption of ["creation deadline", "runtime error"]) {
    test(`#given a cached account #when a retry hits a ${interruption} #then the next wait reuses the account`, async () => {
      const sync = await fixture(true)
      await sync.acquire()
      const work = { ...sync.retryWork }
      const pending = Promise.withResolvers<void>()
      if (interruption === "creation deadline") {
        const started = Promise.withResolvers<void>()
        sync.retryWork.create = () => {
          started.resolve()
          return pending.promise
        }
        const retry = sync.fireTimer()
        await started.promise
        await sync.fireTimer()
        await retry
      } else {
        sync.retryWork.load = async () => {
          throw new Error("runtime unavailable")
        }
        await sync.fireTimer()
      }
      Object.assign(sync.retryWork, work)
      await sync.fireTimer()
      pending.resolve()
      await sync.done(1)
      const state = sync.state()
      await sync.release()
      sync.drainRetry()
      expect(sync.afterWrite()).toEqual({ watches: 0, timers: 0, laterChecks: 0, signedOut: false })
      expect(state).toEqual({ watches: 1, timers: 1, reads: 1 })
    })
  }

  for (const hasLog of [true, false]) {
    test(`#given a ${hasLog ? "branch" : "log"} watch #when the last holder releases after a retry #then later writes do no work`, async () => {
      const sync = await fixture(hasLog)
      await sync.acquire()
      await sync.acquire()
      await sync.fireTimer()
      await sync.release()
      expect(sync.state()).toEqual({ watches: 1, timers: 1, reads: 1 })
      await sync.release()
      sync.drainRetry()
      expect(sync.afterWrite()).toEqual({ watches: 0, timers: 0, laterChecks: 0, signedOut: false })
      await sync.acquire()
      expect(sync.state().reads).toBe(2)
      await sync.release()
      sync.drainRetry()
    })
  }

  test("#given release during setup #when the old read completes after reacquisition #then only the new watch remains", async () => {
    const read = Promise.withResolvers<void>()
    const sync = await fixture(true, read.promise)
    const acquiring = sync.acquire()
    const releasing = sync.release()
    await sync.fireTimer()
    await Promise.all([acquiring, releasing])
    sync.drainRetry()
    await sync.acquire()
    const arms = sync.arms()
    read.resolve()
    await sync.done(0)
    expect(sync.arms()).toBe(arms)
    expect(sync.state()).toEqual({ watches: 1, timers: 1, reads: 2 })
    expect(sync.afterWrite().laterChecks).toBe(1)
    await sync.release()
    sync.drainRetry()
    expect(sync.afterWrite()).toEqual({ watches: 0, timers: 0, laterChecks: 0, signedOut: false })
  })

  for (const order of ["before resume", "after resume", "after second resume", "after release"]) {
    test(`#given a timed out read and idle retry #when the old read finishes ${order} #then it cannot leave a watch`, async () => {
      const read = Promise.withResolvers<void>()
      const twice = order === "after second resume"
      const sync = await fixture(true, read.promise, null, ...(twice ? [null] : []))
      const acquiring = sync.acquire()
      await sync.fireTimer()
      await acquiring
      await sync.fireTimer()
      expect(sync.state()).toEqual({ watches: 0, timers: 0, reads: 2 })
      const finish = async () => {
        const arms = sync.arms()
        read.resolve()
        await sync.done(0)
        expect(sync.arms()).toBe(arms)
      }
      if (order === "before resume") {
        await finish()
        expect(sync.state().watches).toBe(0)
      }
      await Promise.all([sync.resume(), sync.resume()])
      if (twice) {
        expect(sync.state()).toEqual({ watches: 0, timers: 0, reads: 3 })
        await sync.resume()
      }
      expect(sync.state()).toEqual({ watches: 1, timers: 1, reads: twice ? 4 : 3 })
      if (order === "after resume" || twice) await finish()
      await sync.release()
      if (order === "after release") await finish()
      sync.drainRetry()
      expect(sync.afterWrite()).toEqual({ watches: 0, timers: 0, laterChecks: 0, signedOut: false })
    })
  }

  test("#given a retry watching the branch #when the timed out read completes #then the first commit wakes the retry", async () => {
    const read = Promise.withResolvers<void>()
    const sync = await fixture(true, read.promise)
    const acquiring = sync.acquire()
    await sync.fireTimer()
    await acquiring
    await sync.fireTimer()
    expect(sync.state()).toEqual({ watches: 1, timers: 1, reads: 2 })
    const arms = sync.arms()
    read.resolve()
    await sync.done(0)
    expect(sync.arms()).toBe(arms)
    await sync.commit()
    await sync.release()
    expect(sync.afterWrite()).toEqual({ watches: 0, timers: 0, laterChecks: 0, signedOut: false })
  })

  test("#given two timed out reads #when both finish #then only the next pass can watch and wake", async () => {
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const sync = await fixture(true, first.promise, second.promise)
    const acquiring = sync.acquire()
    await sync.fireTimer()
    await acquiring
    const retry = sync.fireTimer()
    await sync.fireTimer()
    await retry
    second.resolve()
    await sync.done(1)
    first.resolve()
    await sync.done(0)
    expect(sync.arms()).toBe(0)
    expect(sync.state()).toEqual({ watches: 0, timers: 1, reads: 2 })
    await sync.fireTimer()
    await sync.done(2)
    await sync.settled()
    expect(sync.state()).toEqual({ watches: 1, timers: 1, reads: 3 })
    await sync.commit()
    await sync.release()
    expect(sync.afterWrite()).toEqual({ watches: 0, timers: 0, laterChecks: 0, signedOut: false })
  })
})
