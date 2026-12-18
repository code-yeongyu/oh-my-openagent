import { describe, expect, test } from "bun:test"
import { createDeviceServiceSessions } from "../../remote/port/device-service"
import { createAttachPool } from "./attach-pool"
import { LookupFenceRefused } from "./ports"
import { openSessionWatch } from "./remote-watch"

describe("remote watch and attach pool timer cleanup", () => {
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
    ;(globalThis as unknown as Record<string, unknown>).setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      const handle = origSet(fn, ms, ...rest)
      if ((ms ?? 0) >= 500) liveTracked.add(handle)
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
        lookupCapMs: 500,
        connect: async () => ({ conn: fakeConn as never, owned: false }),
      })

      const started = await port.watch("dev-1", "sess-1", { record: () => {} })
      expect(started.kind).toBe("ok")
      if (started.kind !== "ok") return

      expect(port.lookup).toBeDefined()
      const looked = await port.lookup?.("dev-1", "dur-1")
      expect(looked?.kind).toBe("found")

      resolveDetached("connection_lost")
      await new Promise((resolve) => origSet(resolve, 25))
      expect(liveTracked.size).toBeGreaterThanOrEqual(2)

      started.watch.stop()
      await port.close?.()
      expect(liveTracked.size).toBe(0)
    } finally {
      for (const handle of liveTracked) origClear(handle)
      ;(globalThis as unknown as Record<string, unknown>).setTimeout = origSet
      ;(globalThis as unknown as Record<string, unknown>).clearTimeout = origClear
    }
  })
})
