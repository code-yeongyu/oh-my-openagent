/// <reference types="bun-types" />

import type { PluginInput } from "@opencode-ai/plugin"
import { afterAll, describe, expect, jest, mock, test } from "bun:test"
import { preserveModuleMocksForTestFile, restoreModuleMocksForTestFile } from "../../testing/module-mock-lifecycle"
import { showVersionToast } from "./hook/startup-toasts"

type CreateAutoUpdateCheckerHook = typeof import("./hook").createAutoUpdateCheckerHook
type HookOptions = Parameters<CreateAutoUpdateCheckerHook>[1]
type HookDeps = NonNullable<Parameters<CreateAutoUpdateCheckerHook>[2]>

let latestVersionCallCount = 0
let scheduleDeferredStartupCheckCallCount = 0

const flushMicrotasks = async (count: number): Promise<void> => {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve()
  }
}

const latestVersionMock = async () => {
  latestVersionCallCount += 1
  return "3.0.1"
}

const scheduleDeferredStartupCheckMock = (runCheck: () => void) => {
  scheduleDeferredStartupCheckCallCount += 1
  scheduledCheck = runCheck
}

let scheduledCheck: (() => void) | null = null

mock.module("./hook/deferred-startup-check", () => ({
  scheduleDeferredStartupCheck: scheduleDeferredStartupCheckMock,
}))
preserveModuleMocksForTestFile(import.meta.url)

afterAll(() => {
  restoreModuleMocksForTestFile(import.meta.url)
})

const createPluginInput = (): PluginInput =>
  ({
    client: {} as PluginInput["client"],
    directory: "/tmp/project",
    project: {} as PluginInput["project"],
    worktree: "/tmp/project",
    experimental_workspace: { register: () => undefined },
    serverUrl: new URL("https://example.com"),
    $: {} as PluginInput["$"],
  }) satisfies PluginInput

const createDeps = (overrides: Partial<HookDeps> = {}) => {
  const showConfigErrorsIfAny = mock(async () => undefined)
  const updateAndShowConnectedProvidersCacheStatus = mock(async () => undefined)
  const refreshModelCapabilitiesOnStartup = mock(async () => undefined)
  const showModelCacheWarningIfNeeded = mock(async () => undefined)
  const showLocalDevToast = mock(async () => undefined)
  const showVersionToast = mock(async () => undefined)
  const runBackgroundUpdateCheck = mock(async () => {
    await latestVersionMock()
  })

  const deps: HookDeps = {
    getBundledVersion: () => "3.0.0",
    getCachedVersion: () => "3.0.0",
    getLocalDevVersion: () => null,
    showConfigErrorsIfAny,
    updateAndShowConnectedProvidersCacheStatus,
    refreshModelCapabilitiesOnStartup,
    showModelCacheWarningIfNeeded,
    showLocalDevToast,
    showVersionToast,
    runBackgroundUpdateCheck,
    log: () => undefined,
    ...overrides,
  }

  return {
    deps,
    mocks: {
      showConfigErrorsIfAny,
      updateAndShowConnectedProvidersCacheStatus,
      refreshModelCapabilitiesOnStartup,
      showModelCacheWarningIfNeeded,
      showLocalDevToast,
      showVersionToast,
      runBackgroundUpdateCheck,
    },
  }
}

const createHook = async (options: HookOptions = {}, overrides: Partial<HookDeps> = {}, ctx = createPluginInput()) => {
  const module = await import("./hook")
  const { deps, mocks } = createDeps(overrides)

  return {
    hook: module.createAutoUpdateCheckerHook(
      ctx,
      {
        showStartupToast: true,
        autoUpdate: false,
        ...options,
      },
      deps,
    ),
    mocks,
  }
}

const resetDeferredState = (): void => {
  latestVersionCallCount = 0
  scheduleDeferredStartupCheckCallCount = 0
  scheduledCheck = null
}

const runScheduledCheck = async (): Promise<void> => {
  scheduledCheck?.()
  await flushMicrotasks(8)
}

const triggerSessionCreated = (
  hook: ReturnType<CreateAutoUpdateCheckerHook>,
  properties?: { info?: { parentID?: string } },
): void => {
  hook.event({ event: { type: "session.created", properties } })
}

const triggerSessionIdle = (hook: ReturnType<CreateAutoUpdateCheckerHook>): void => {
  hook.event({ event: { type: "session.idle" } })
}

describe("auto-update-checker hook", () => {
  test("schedules deferred check on session.created without parentID", async () => {
    // given
    resetDeferredState()
    const { hook, mocks } = await createHook()

    // when
    triggerSessionCreated(hook)

    // then
    expect(scheduleDeferredStartupCheckCallCount).toBe(1)
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
    expect(latestVersionCallCount).toBe(0)

    // when
    await runScheduledCheck()

    // then
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.runBackgroundUpdateCheck).toHaveBeenCalledTimes(1)
    expect(latestVersionCallCount).toBe(1)
  })

  test("does not schedule a duplicate check on session.created with parentID", async () => {
    // given
    resetDeferredState()
    const { hook, mocks } = await createHook()

    // when
    triggerSessionCreated(hook, { info: { parentID: "parent-123" } })

    // then - only the single startup check is scheduled
    expect(scheduleDeferredStartupCheckCallCount).toBe(1)
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
  })

  test("does not schedule a duplicate check on session.idle", async () => {
    // given
    resetDeferredState()
    const { hook, mocks } = await createHook()

    // when
    triggerSessionIdle(hook)

    // then - only the single startup check is scheduled
    expect(scheduleDeferredStartupCheckCallCount).toBe(1)
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
  })

  test("skips startup checks and toasts on session.created in CLI run mode", async () => {
    // given
    resetDeferredState()
    process.env.OPENCODE_CLI_RUN_MODE = "true"
    const { hook, mocks } = await createHook({ isSisyphusEnabled: true, autoUpdate: true })

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then
    expect(scheduleDeferredStartupCheckCallCount).toBe(0)
    expect(mocks.showConfigErrorsIfAny).not.toHaveBeenCalled()
    expect(mocks.updateAndShowConnectedProvidersCacheStatus).not.toHaveBeenCalled()
    expect(mocks.refreshModelCapabilitiesOnStartup).not.toHaveBeenCalled()
    expect(mocks.showModelCacheWarningIfNeeded).not.toHaveBeenCalled()
    expect(mocks.showLocalDevToast).not.toHaveBeenCalled()
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
  })

  test("runs the deferred startup checks and paints the version toast on the shared 90ms clock", async () => {
    // given
    resetDeferredState()
    const titles: string[] = []
    const ctx = createPluginInput()
    ctx.client = {
      ...ctx.client,
      tui: {
        ...ctx.client.tui,
        showToast: mock(async ({ body }: { body: { title: string } }) => {
          titles.push(body.title)
          await new Promise<void>((resolve) => setTimeout(resolve, 20))
        }),
      } as PluginInput["client"]["tui"],
    }
    const versionToast = mock(showVersionToast)
    const { hook, mocks } = await createHook({}, { showVersionToast: versionToast }, ctx)

    // when
    jest.useFakeTimers()
    jest.setSystemTime(new Date(180))
    try {
      triggerSessionCreated(hook)
      await runScheduledCheck()
      jest.advanceTimersByTime(20)
      await flushMicrotasks(8)
      jest.advanceTimersByTime(69)
      await flushMicrotasks(8)
      const beforeNextFrame = titles.length
      jest.advanceTimersByTime(1)
      await flushMicrotasks(8)
      void showVersionToast(ctx, "3.0.1", "Later startup")

      // then
      expect(titles).toEqual(["⠹ OhMyOpenCode 3.0.0", "⠸ OhMyOpenCode 3.0.0", "⠸ OhMyOpenCode 3.0.1"])
      expect(beforeNextFrame).toBe(1)
      expect(mocks.showConfigErrorsIfAny).toHaveBeenCalledTimes(1)
      expect(mocks.updateAndShowConnectedProvidersCacheStatus).toHaveBeenCalledTimes(1)
      expect(mocks.refreshModelCapabilitiesOnStartup).toHaveBeenCalledTimes(1)
      expect(mocks.showModelCacheWarningIfNeeded).toHaveBeenCalledTimes(1)
      expect(versionToast).toHaveBeenCalledTimes(1)
      expect(mocks.runBackgroundUpdateCheck).toHaveBeenCalledTimes(1)
    } finally {
      jest.clearAllTimers()
      jest.useRealTimers()
    }
  })

  test("keeps toasts that start between frames on the shared frame boundaries", async () => {
    // given: two toasts whose operations start off the 90 ms grid, each answered at once
    const titles = { first: [] as string[], second: [] as string[] }
    const contextFor = (key: keyof typeof titles): PluginInput => {
      const ctx = createPluginInput()
      ctx.client.tui = {
        ...ctx.client.tui,
        showToast: mock(async ({ body }: { body: { title: string } }) => {
          titles[key].push(body.title)
        }),
      } as PluginInput["client"]["tui"]
      return ctx
    }
    const advanceBy = async (ms: number): Promise<void> => {
      for (let elapsed = 0; elapsed < ms; elapsed += 1) {
        jest.advanceTimersByTime(1)
        await flushMicrotasks(8)
      }
    }

    jest.useFakeTimers()
    jest.setSystemTime(20)
    try {
      // when: the first starts at 20 ms, the second at 100 ms, and the clock reaches 195 ms
      void showVersionToast(contextFor("first"), "3.0.0", "First")
      await flushMicrotasks(8)
      await advanceBy(80)
      void showVersionToast(contextFor("second"), "3.0.0", "Second")
      await flushMicrotasks(8)
      await advanceBy(95)

      // then: both repainted at the shared 90 and 180 ms boundaries, so they show the same frame
      expect(titles.first).toEqual(["⠋ OhMyOpenCode 3.0.0", "⠙ OhMyOpenCode 3.0.0", "⠹ OhMyOpenCode 3.0.0"])
      expect(titles.second).toEqual(["⠙ OhMyOpenCode 3.0.0", "⠹ OhMyOpenCode 3.0.0"])
    } finally {
      jest.clearAllTimers()
      jest.useRealTimers()
    }
  })

  test.each([
    { direction: "backward", step: -9_180, glyph: "⠏" },
    { direction: "forward", step: 9_180, glyph: "⠸" },
  ])("keeps the five-second toast window across a $direction wall-clock step", async ({ step, glyph }) => {
    const toasts: Array<{ title: string; duration: number }> = []
    const ctx = createPluginInput()
    ctx.client.tui = {
      ...ctx.client.tui,
      showToast: mock(async ({ body }: { body: { title: string; duration: number } }) => {
        toasts.push(body)
      }),
    } as PluginInput["client"]["tui"]

    jest.useFakeTimers()
    jest.setSystemTime(18_000)
    let finished = false
    try {
      void showVersionToast(ctx, "3.0.0", "Startup").then(() => {
        finished = true
      })
      jest.setSystemTime(18_000 + step)
      for (let elapsed = 90; elapsed <= 4_950; elapsed += 90) {
        jest.advanceTimersByTime(90)
        await flushMicrotasks(8)
      }
      jest.advanceTimersByTime(49)
      await flushMicrotasks(8)
      expect(finished).toBe(false)
      jest.advanceTimersByTime(1)
      await flushMicrotasks(8)
      expect(finished).toBe(true)
      expect(toasts).toHaveLength(56)
      expect(toasts[1]?.title).toBe(`${glyph} OhMyOpenCode 3.0.0`)
      expect(toasts.at(-1)?.duration).toBe(100)
    } finally {
      jest.clearAllTimers()
      jest.useRealTimers()
    }
  })

  test("guards double execution across repeated session.created events", async () => {
    // given
    resetDeferredState()
    const { hook, mocks } = await createHook()

    // when
    triggerSessionCreated(hook)
    triggerSessionCreated(hook)

    // then
    expect(scheduleDeferredStartupCheckCallCount).toBe(1)

    // when
    await runScheduledCheck()
    triggerSessionCreated(hook)

    // then
    expect(scheduleDeferredStartupCheckCallCount).toBe(1)
    expect(mocks.showConfigErrorsIfAny).toHaveBeenCalledTimes(1)
    expect(mocks.updateAndShowConnectedProvidersCacheStatus).toHaveBeenCalledTimes(1)
    expect(mocks.showModelCacheWarningIfNeeded).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.runBackgroundUpdateCheck).toHaveBeenCalledTimes(1)
  })

  test("shows localDevToast when local dev version exists", async () => {
    // given
    resetDeferredState()
    const { hook, mocks } = await createHook(
      {},
      {
        getLocalDevVersion: () => "3.0.0-dev",
      },
    )

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then
    expect(mocks.showConfigErrorsIfAny).toHaveBeenCalledTimes(1)
    expect(mocks.updateAndShowConnectedProvidersCacheStatus).toHaveBeenCalledTimes(1)
    expect(mocks.showModelCacheWarningIfNeeded).toHaveBeenCalledTimes(1)
    expect(mocks.showLocalDevToast).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
    expect(latestVersionCallCount).toBe(0)
  })

  test("passes correct toast message with sisyphus enabled", async () => {
    // given
    resetDeferredState()
    const { hook, mocks } = await createHook({ isSisyphusEnabled: true })

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).toHaveBeenCalledWith(expect.anything(), "3.0.0", expect.stringContaining("Sisyphus"))
  })

  // regression: issue #4211 - banner must show bundled (build-time) version, not the
  // potentially stale package.json sitting in OpenCode's plugin cache.
  test("banner shows bundled build-time version even when cached install drifts", async () => {
    // given: cached install reports an old version (simulating a stale plugin cache),
    //         bundled (build-time) reports the actually-loaded build's version
    resetDeferredState()
    const { hook, mocks } = await createHook(
      {},
      {
        getCachedVersion: () => "4.0.0",
        getBundledVersion: () => "4.3.0",
        getLocalDevVersion: () => null,
      },
    )

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then: banner displays the bundled version, never the stale cached one
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).toHaveBeenCalledWith(expect.anything(), "4.3.0", expect.any(String))
  })

  test("local dev version still wins over bundled version on the banner", async () => {
    // given
    resetDeferredState()
    const { hook, mocks } = await createHook(
      {},
      {
        getBundledVersion: () => "4.3.0",
        getLocalDevVersion: () => "5.0.0-dev",
      },
    )

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then: localDev takes precedence so contributors see their working build
    expect(mocks.showLocalDevToast).toHaveBeenCalledTimes(1)
    expect(mocks.showLocalDevToast).toHaveBeenCalledWith(expect.anything(), "5.0.0-dev", expect.any(Boolean))
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
  })

  test("banner falls back to cached version when the bundled version dep is absent", async () => {
    // given: an injected-deps caller predating getBundledVersion keeps the legacy banner
    resetDeferredState()
    const { hook, mocks } = await createHook(
      {},
      {
        getBundledVersion: undefined,
        getCachedVersion: () => "3.9.9",
        getLocalDevVersion: () => null,
      },
    )

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then: the cached-version banner still renders instead of crashing the deferred check
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).toHaveBeenCalledWith(expect.anything(), "3.9.9", expect.any(String))
  })

  test("#given a resumed session that never emits session.created #when the hook is created #then it still schedules and runs the startup and update check", async () => {
    // given - opencode --session <id> resumes without emitting session.created (#17606)
    resetDeferredState()
    const { mocks } = await createHook()

    // then - scheduled immediately at plugin start without waiting for session.created
    expect(scheduleDeferredStartupCheckCallCount).toBe(1)

    // when
    await runScheduledCheck()

    // then
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.runBackgroundUpdateCheck).toHaveBeenCalledTimes(1)
  })

  test("#given registry lookup fails on startup #when retrying #then it backs off and retries only the background check until recovery", async () => {
    // given
    resetDeferredState()
    const scheduledTimers: Array<{ delayMs: number; callback: () => void; cancelled: boolean }> = []
    const scheduleTimer = (callback: () => void, delayMs: number): (() => void) => {
      const entry = { delayMs, callback, cancelled: false }
      scheduledTimers.push(entry)
      return () => {
        entry.cancelled = true
      }
    }
    let attempt = 0
    const runBackgroundUpdateCheck = mock(async () => {
      attempt += 1
      if (attempt <= 2) {
        return { status: "fetch-failed" as const }
      }
      return { status: "up-to-date" as const }
    })

    const { hook, mocks } = await createHook({}, {
      runBackgroundUpdateCheck: runBackgroundUpdateCheck as unknown as HookDeps["runBackgroundUpdateCheck"],
      scheduleTimer,
      retryDelaysMs: [1_000, 5_000],
      periodicCheckIntervalMs: 60_000,
    } as Partial<HookDeps>)

    // when - startup fires and first registry lookup fails
    await runScheduledCheck()

    // then - first retry scheduled at 1_000 ms
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(runBackgroundUpdateCheck).toHaveBeenCalledTimes(1)
    expect(scheduledTimers.map((t) => t.delayMs)).toEqual([1_000])

    // when - first retry fails too
    scheduledTimers[0]?.callback()
    await flushMicrotasks(8)

    // then - backed off to 5_000 ms without repeating startup toasts
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(runBackgroundUpdateCheck).toHaveBeenCalledTimes(2)
    expect(scheduledTimers.map((t) => t.delayMs)).toEqual([1_000, 5_000])

    // when - second retry succeeds
    scheduledTimers[1]?.callback()
    await flushMicrotasks(8)

    // then - switches to periodic 60_000 ms interval
    expect(runBackgroundUpdateCheck).toHaveBeenCalledTimes(3)
    expect(scheduledTimers.map((t) => t.delayMs)).toEqual([1_000, 5_000, 60_000])

    // when - disposed
    hook.dispose()

    // then - active periodic timer is cancelled
    expect(scheduledTimers[2]?.cancelled).toBe(true)
  })

  test("#given a long-lived process #when periodic re-checks run #then duplicate notices are suppressed and newer versions notify", async () => {
    // given
    resetDeferredState()
    const scheduledTimers: Array<{ delayMs: number; callback: () => void; cancelled: boolean }> = []
    const scheduleTimer = (callback: () => void, delayMs: number): (() => void) => {
      const entry = { delayMs, callback, cancelled: false }
      scheduledTimers.push(entry)
      return () => {
        entry.cancelled = true
      }
    }
    const notifiedKeys: string[] = []
    const versions = ["5.1.164", "5.1.164", "5.1.178"]
    let checkIndex = 0
    const runBackgroundUpdateCheck = mock(
      async (
        _ctx: PluginInput,
        _autoUpdate: boolean,
        _getToastMessage: (isUpdate: boolean, latestVersion?: string) => string,
        options?: { shouldNotify?: (noticeKey: string) => boolean },
      ) => {
        const version = versions[checkIndex++] ?? "5.1.178"
        const key = `sandbox-staged:${version}`
        if (options?.shouldNotify?.(key) ?? true) {
          notifiedKeys.push(key)
        }
        return { status: "updated" as const, latestVersion: version, noticeKey: key }
      },
    )

    const { hook } = await createHook(
      {},
      {
        runBackgroundUpdateCheck,
        scheduleTimer,
        periodicCheckIntervalMs: 60_000,
      },
    )

    // when - startup check discovers 5.1.164
    await runScheduledCheck()
    // when - first periodic check still sees 5.1.164
    scheduledTimers[0]?.callback()
    await flushMicrotasks(8)
    // when - second periodic check discovers 5.1.178
    scheduledTimers[1]?.callback()
    await flushMicrotasks(8)

    // then - 5.1.164 notified once, duplicate suppressed, 5.1.178 notified
    expect(notifiedKeys).toEqual(["sandbox-staged:5.1.164", "sandbox-staged:5.1.178"])
    hook.dispose()
  })

  test("#given dispose is called before startup check fires #when the deferred callback runs #then no startup or update checks execute", async () => {
    // given
    resetDeferredState()
    const { hook, mocks } = await createHook()

    // when
    hook.dispose()
    await runScheduledCheck()

    // then
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
  })

  test("#given ctx.client has no tui surface #when the real startup toast runs #then it exits cleanly without throwing and still runs update checks", async () => {
    // given
    resetDeferredState()
    const headlessCtx = createPluginInput()
    headlessCtx.client = {} as PluginInput["client"]
    const { hook, mocks } = await createHook({}, { showVersionToast }, headlessCtx)

    // when
    await runScheduledCheck()

    // then
    expect(mocks.runBackgroundUpdateCheck).toHaveBeenCalledTimes(1)
    hook.dispose()
  })
})
