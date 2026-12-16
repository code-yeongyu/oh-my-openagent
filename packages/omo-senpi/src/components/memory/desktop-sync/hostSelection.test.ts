import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import type { DesktopSyncEngineWire } from "./desktopSyncAccount"
import { MEMORY_SYNC_BOOTSTRAP_MS, type MemorySyncSelection, selectHostMemorySyncSource } from "./hostSelection"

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

// #12048: the bootstrap bound must cover the lazy sidecar import, not start after it.
test("#given a declared launch whose sidecar import never settles #when the bound passes #then the selection is unavailable", async () => {
  jest.useFakeTimers()
  const host = selectHostMemorySyncSource({ declared: () => true, sidecar: () => new Promise(() => {}) })
  jest.advanceTimersByTime(MEMORY_SYNC_BOOTSTRAP_MS)
  expect(await host.selection).toEqual({ kind: "unavailable", reason: "private_channel_unavailable" })
})

test("#given a sidecar that loads after the bound and claims a channel #when it lands #then that channel is closed", async () => {
  jest.useFakeTimers()
  const { promise: loaded, resolve: load } = Promise.withResolvers<void>()
  const channel = wire()
  const closed = new Promise<void>((resolve) =>
    channel.signal.addEventListener("abort", () => resolve(), { once: true }),
  )
  const host = selectHostMemorySyncSource({
    declared: () => true,
    sidecar: async () => {
      await loaded
      return {
        claimInheritedDesktopSync: async () => {
          const selection: MemorySyncSelection = { kind: "desktop", channel }
          return selection
        },
        serveWorkerPort: () => undefined,
      }
    },
  })
  jest.advanceTimersByTime(MEMORY_SYNC_BOOTSTRAP_MS)
  expect(await host.selection).toEqual({ kind: "unavailable", reason: "private_channel_unavailable" })
  load()
  await closed
  expect(channel.signal.aborted).toBe(true)
})
