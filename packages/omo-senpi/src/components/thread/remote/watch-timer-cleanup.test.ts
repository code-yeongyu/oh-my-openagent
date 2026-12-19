import { describe, expect, test } from "bun:test"
import { abortableRetryDelay, createDeviceServiceSessions } from "../../remote/port/device-service"
import { createAttachPool } from "./attach-pool"
import { LookupFenceRefused } from "./ports"
import { openSessionWatch } from "./remote-watch"

describe("remote watch and attach pool timer cleanup", () => {
  test("#given abort fires while the delay listener is being installed #when the retry delay starts #then it clears its timer and resolves", async () => {
    const controller = new AbortController()
    const originalAdd = AbortSignal.prototype.addEventListener
    let injected = false
    AbortSignal.prototype.addEventListener = function (
      this: AbortSignal,
      type: string,
      listener: unknown,
      options?: unknown,
    ) {
      if (!injected && type === "abort") {
        injected = true
        controller.abort()
      }
      return originalAdd.call(this, type, listener as never, options as never)
    } as typeof AbortSignal.prototype.addEventListener

    try {
      let settled = false
      void abortableRetryDelay(60_000, controller.signal).then(() => {
        settled = true
      })
      for (let i = 0; i < 20 && !settled; i += 1) await Promise.resolve()
      expect(controller.signal.aborted).toBe(true)
      expect(settled).toBe(true)
    } finally {
      AbortSignal.prototype.addEventListener = originalAdd
    }
  })

  test("#given a watch stopped during re-attach backoff #when stop() runs #then the delay signal aborts immediately and no further attach runs", async () => {
    let resolveDetached!: (reason: string) => void
    let holds = 0
    let delaySignal: AbortSignal | undefined
    let delayCancelled = false

    const started = await openSessionWatch(
      {
        hold: async () => {
          holds += 1
          if (holds > 1) throw new Error("transient_disconnect")
          return {
            session: {
              key: "sess-1",
              attached: {
                detached: new Promise<string>((resolve) => {
                  resolveDetached = resolve
                }),
                onEvent: () => () => {},
                detach: async () => {},
              } as never,
              catalog: {} as never,
            },
            release: () => {},
            invalidate: () => {},
          }
        },
        getState: async () => ({ kind: "refused", reason: "unreachable" }),
        locate: async () => "sess-1",
        delay: (_ms, signal) =>
          new Promise<void>((resolve) => {
            delaySignal = signal
            if (signal?.aborted) {
              delayCancelled = true
              return resolve()
            }
            signal?.addEventListener(
              "abort",
              () => {
                delayCancelled = true
                resolve()
              },
              { once: true },
            )
          }),
      },
      "dev-1",
      "sess-1",
      { record: () => {} },
    )
    expect(started.kind).toBe("ok")
    if (started.kind !== "ok") return

    resolveDetached("connection_lost")
    for (let i = 0; i < 20 && delaySignal === undefined; i += 1) {
      await Promise.resolve()
    }
    expect(delaySignal).toBeDefined()
    expect(delaySignal?.aborted).toBe(false)

    started.watch.stop()
    expect(delaySignal?.aborted).toBe(true)
    expect(delayCancelled).toBe(true)
    expect(await started.watch.ended).toBe("stopped")
    expect(holds).toBe(2)
  })

  test("#given a watch stopped during locate LookupFenceRefused backoff #when stop() runs #then the relocate delay aborts immediately", async () => {
    let resolveDetached!: (reason: string) => void
    let delaySignal: AbortSignal | undefined
    let locates = 0

    const started = await openSessionWatch(
      {
        hold: async () => ({
          session: {
            key: "sess-1",
            attached: {
              detached: new Promise<string>((resolve) => {
                resolveDetached = resolve
              }),
              onEvent: (listener: (event: unknown) => void) => {
                listener({ kind: "snapshot", snapshot: { attach_id: 1, state: { durableSessionId: "dur-1" } } })
                return () => {}
              },
              detach: async () => {},
            } as never,
            catalog: {} as never,
          },
          release: () => {},
          invalidate: () => {},
        }),
        getState: async () => ({ kind: "ok", response: { data: { durableSessionId: "dur-1" } } }),
        locate: async () => {
          locates += 1
          throw new LookupFenceRefused()
        },
        delay: (_ms, signal) =>
          new Promise<void>((resolve) => {
            delaySignal = signal
            signal?.addEventListener("abort", () => resolve(), { once: true })
          }),
      },
      "dev-1",
      "sess-1",
      { record: () => {} },
    )
    expect(started.kind).toBe("ok")
    if (started.kind !== "ok") return

    resolveDetached("session_closed")
    for (let i = 0; i < 20 && delaySignal === undefined; i += 1) {
      await Promise.resolve()
    }
    expect(delaySignal).toBeDefined()
    expect(locates).toBe(1)

    started.watch.stop()
    expect(delaySignal?.aborted).toBe(true)
    expect(await started.watch.ended).toBe("stopped")
    expect(locates).toBe(1)
  })

  test("#given an idle pooled attach #when attached.detached resolves before idleMs #then its idle timer is cleared immediately", async () => {
    const origSet = globalThis.setTimeout
    const origClear = globalThis.clearTimeout
    const liveLongTimers = new Set<ReturnType<typeof setTimeout>>()
    ;(globalThis as unknown as Record<string, unknown>).setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      const handle = origSet(fn, ms, ...rest)
      if ((ms ?? 0) >= 60_000) liveLongTimers.add(handle)
      return handle
    }) as typeof setTimeout
    ;(globalThis as unknown as Record<string, unknown>).clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) liveLongTimers.delete(handle)
      return origClear(handle)
    }) as typeof clearTimeout

    try {
      const detachers: Array<() => void> = []
      const pool = createAttachPool(
        async () => ({}) as never,
        async (_conn, _device, sid) => ({
          key: sid,
          attached: {
            detached: new Promise<void>((resolve) => {
              detachers.push(resolve)
            }),
            onEvent: () => () => {},
            detach: async () => {},
          } as never,
        }),
        600_000,
      )

      for (let i = 0; i < 10; i += 1) {
        const held = await pool.hold("dev-1", `sess-${i}`)
        held.release()
      }
      expect(liveLongTimers.size).toBe(10)

      for (const detach of detachers) detach()
      await Promise.resolve()
      await Promise.resolve()
      expect(liveLongTimers.size).toBe(0)
    } finally {
      for (const handle of liveLongTimers) origClear(handle)
      ;(globalThis as unknown as Record<string, unknown>).setTimeout = origSet
      ;(globalThis as unknown as Record<string, unknown>).clearTimeout = origClear
    }
  })

  test("#given default retryDelay and pending lookup expiry timers #when watch.stop() and port.close() run #then all timers are cleared immediately", async () => {
    const origSet = globalThis.setTimeout
    const origClear = globalThis.clearTimeout
    const liveTracked = new Set<ReturnType<typeof setTimeout>>()
    let maxTracked = 0
    let resolveTimersTracked!: () => void
    const timersTracked = new Promise<void>((resolve) => {
      resolveTimersTracked = resolve
    })
    ;(globalThis as unknown as Record<string, unknown>).setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      let handle!: ReturnType<typeof setTimeout>
      handle = origSet(
        (...args: unknown[]) => {
          liveTracked.delete(handle)
          fn(...args)
        },
        ms,
        ...rest,
      )
      if ((ms ?? 0) >= 500) {
        liveTracked.add(handle)
        maxTracked = Math.max(maxTracked, liveTracked.size)
        if (maxTracked >= 2) resolveTimersTracked()
      }
      return handle
    }) as typeof setTimeout
    ;(globalThis as unknown as Record<string, unknown>).clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) liveTracked.delete(handle)
      return origClear(handle)
    }) as typeof clearTimeout

    try {
      let resolveDetached!: (reason: string) => void
      let attachCalls = 0
      const fakeConn = {
        carriesWakeMark: false,
        takesSingleLocate: true,
        closed: new Promise<void>(() => {}),
        close: () => {},
        locate: async () => ({ key: "k-1" }),
        attach: async () => {
          attachCalls += 1
          if (attachCalls > 1) throw new Error("transient_down")
          return {
            detached: new Promise<string>((resolve) => {
              resolveDetached = resolve
            }),
            onEvent: () => () => {},
            detach: async () => {},
            command: async () => ({ outcome: { state: "ok", response: {} } }),
            read: async () => ({ entries: [] }),
          }
        },
      }
      const port = createDeviceServiceSessions({
        version: "test",
        lookupCapMs: 60_000,
        connect: async () => ({ conn: fakeConn as never, owned: false }),
      })

      const started = await port.watch("dev-1", "sess-1", { record: () => {} })
      expect(started.kind).toBe("ok")
      if (started.kind !== "ok") return

      expect(port.lookup).toBeDefined()
      const looked = await port.lookup?.("dev-1", "dur-1")
      expect(looked?.kind).toBe("found")

      resolveDetached("connection_lost")
      await timersTracked
      expect(maxTracked).toBeGreaterThanOrEqual(2)

      started.watch.stop()
      await port.close?.()
      expect(liveTracked.size).toBe(0)
    } finally {
      for (const handle of liveTracked) origClear(handle)
      ;(globalThis as unknown as Record<string, unknown>).setTimeout = origSet
      ;(globalThis as unknown as Record<string, unknown>).clearTimeout = origClear
    }
  })

  test("#given an in-flight hung single-probe locate and a completed pending lookup #when port.close() or conn.closed runs #then settleBound and pending lookup timers are cleared immediately", async () => {
    const origSet = globalThis.setTimeout
    const origClear = globalThis.clearTimeout
    const liveLong = new Set<ReturnType<typeof setTimeout>>()
    ;(globalThis as unknown as Record<string, unknown>).setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      let handle!: ReturnType<typeof setTimeout>
      handle = origSet(
        (...args: unknown[]) => {
          liveLong.delete(handle)
          fn(...args)
        },
        ms,
        ...rest,
      )
      if ((ms ?? 0) >= 5_000) liveLong.add(handle)
      return handle
    }) as typeof setTimeout
    ;(globalThis as unknown as Record<string, unknown>).clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) liveLong.delete(handle)
      return origClear(handle)
    }) as typeof clearTimeout

    try {
      // Case 1: port.close() while locate is hung clears the 4x lookupCapMs settleBound timer
      {
        const fakeConn = {
          carriesWakeMark: false,
          takesSingleLocate: true,
          closed: new Promise<void>(() => {}),
          close: () => {},
          locate: () => new Promise<{ readonly key: string }>(() => {}),
        }
        const port = createDeviceServiceSessions({
          version: "test",
          lookupCapMs: 5_000,
          connect: async () => ({ conn: fakeConn as never, owned: false }),
        })
        void port.lookup?.("dev-1", "dur-hung")
        await new Promise((resolve) => origSet(resolve, 10))
        expect(liveLong.size).toBeGreaterThanOrEqual(1)
        await port.close?.()
        expect(liveLong.size).toBe(0)
      }

      // Case 2: conn.closed clears pending lookup expiry timers without waiting for 4x lookupCapMs
      {
        let markClosed!: () => void
        const fakeConn = {
          carriesWakeMark: false,
          takesSingleLocate: true,
          closed: new Promise<void>((resolve) => {
            markClosed = resolve
          }),
          close: () => {},
          locate: async () => ({ key: "k-2" }),
        }
        const port = createDeviceServiceSessions({
          version: "test",
          lookupCapMs: 5_000,
          connect: async () => ({ conn: fakeConn as never, owned: false }),
        })
        const looked = await port.lookup?.("dev-1", "dur-2")
        expect(looked?.kind).toBe("found")
        await Promise.resolve()
        expect(liveLong.size).toBeGreaterThanOrEqual(1)
        markClosed()
        await new Promise((resolve) => origSet(resolve, 10))
        expect(liveLong.size).toBe(0)
      }
    } finally {
      for (const handle of liveLong) origClear(handle)
      ;(globalThis as unknown as Record<string, unknown>).setTimeout = origSet
      ;(globalThis as unknown as Record<string, unknown>).clearTimeout = origClear
    }
  })
})
