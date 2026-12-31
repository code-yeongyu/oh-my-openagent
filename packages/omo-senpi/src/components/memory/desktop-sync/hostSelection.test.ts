import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import type { DesktopSyncEngineWire } from "./desktopSyncAccount"
import {
  MEMORY_SYNC_BOOTSTRAP_MS,
  MEMORY_SYNC_SIDECAR_LOAD_MS,
  type MemorySyncSelection,
  selectHostMemorySyncSource,
} from "./hostSelection"

const HOST_KEY = Symbol.for("omo.memory-sync.host-selection.v10")
beforeEach(() => Reflect.deleteProperty(globalThis, HOST_KEY))
afterEach(() => {
  jest.useRealTimers()
  Reflect.deleteProperty(globalThis, HOST_KEY)
})

const wire = (): DesktopSyncEngineWire => {
  const lifetime = new AbortController()
  return {
    signal: lifetime.signal,
    close: () => lifetime.abort(),
    onEvent: () => () => {},
    request: async () => {
      throw new Error("unused")
    },
  }
}

test("#given bootstrap bound constants #when checked directly #then sidecar load is 60s and claim bootstrap is 10s", () => {
  // #16044: pin exact literals so silently loosening either bound fails this test.
  expect(MEMORY_SYNC_SIDECAR_LOAD_MS).toBe(60_000)
  expect(MEMORY_SYNC_BOOTSTRAP_MS).toBe(10_000)
})

// #12048 / #16044: a stuck sidecar import still settles unavailable at the 60s import bound.
test("#given a declared launch whose sidecar import never settles #when the 60s import bound passes #then the selection is unavailable", async () => {
  jest.useFakeTimers()
  let settled = false
  const host = selectHostMemorySyncSource({ declared: () => true, sidecar: () => new Promise(() => {}) })
  void host.selection.then(() => {
    settled = true
  })
  jest.advanceTimersByTime(59_999)
  await Promise.resolve()
  expect(settled).toBe(false)
  jest.advanceTimersByTime(1)
  expect(await host.selection).toEqual({ kind: "unavailable", reason: "private_channel_unavailable" })
})

// #16044: a cold Windows start where sidecar import takes > 10s (< 60s) still gets its full 10s claim budget.
test("#given a slow sidecar import past 10s #when it loads before 60s and claims promptly #then desktop sync connects", async () => {
  jest.useFakeTimers()
  const { promise: loaded, resolve: load } = Promise.withResolvers<undefined>()
  const channel = wire()
  const host = selectHostMemorySyncSource({
    declared: () => true,
    sidecar: async () => {
      await loaded
      return {
        claimInheritedDesktopSync: async () => ({ kind: "desktop", channel }),
        serveWorkerPort: () => undefined,
      }
    },
  })
  jest.advanceTimersByTime(15_000)
  await Promise.resolve()
  load(undefined)
  expect(await host.selection).toEqual({ kind: "desktop", channel })
  expect(channel.signal.aborted).toBe(false)
})

test("#given a sidecar that loads after 60s #when it finally resolves #then it never claims a channel", async () => {
  jest.useFakeTimers()
  const { promise: loaded, resolve: load } = Promise.withResolvers<undefined>()
  let claimed = false
  const host = selectHostMemorySyncSource({
    declared: () => true,
    sidecar: async () => {
      await loaded
      return {
        claimInheritedDesktopSync: async () => {
          claimed = true
          return { kind: "desktop", channel: wire() }
        },
        serveWorkerPort: () => undefined,
      }
    },
  })
  jest.advanceTimersByTime(60_000)
  expect(await host.selection).toEqual({ kind: "unavailable", reason: "private_channel_unavailable" })
  load(undefined)
  await Promise.resolve()
  await Promise.resolve()
  expect(claimed).toBe(false)
})

test("#given a claim that lands after the 10s bootstrap bound #when it resolves #then that late channel is closed", async () => {
  jest.useFakeTimers()
  const { promise: claimStarted, resolve: markClaimStarted } = Promise.withResolvers<undefined>()
  const { promise: claimReady, resolve: finishClaim } = Promise.withResolvers<undefined>()
  const channel = wire()
  const closed = new Promise<void>((resolve) =>
    channel.signal.addEventListener("abort", () => resolve(), { once: true }),
  )
  const host = selectHostMemorySyncSource({
    declared: () => true,
    sidecar: async () => ({
      claimInheritedDesktopSync: async () => {
        markClaimStarted(undefined)
        await claimReady
        const selection: MemorySyncSelection = { kind: "desktop", channel }
        return selection
      },
      serveWorkerPort: () => undefined,
    }),
  })
  await claimStarted
  jest.advanceTimersByTime(10_000)
  expect(await host.selection).toEqual({ kind: "unavailable", reason: "private_channel_unavailable" })
  finishClaim(undefined)
  await closed
  expect(channel.signal.aborted).toBe(true)
})
