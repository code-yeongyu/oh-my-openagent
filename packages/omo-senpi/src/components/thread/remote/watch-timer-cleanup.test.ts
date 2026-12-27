import { describe, expect, test } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import { awaitWithinTestBudget } from "../../../../../../test-support/test-deadline"
import { abortableRetryDelay } from "../../remote/port/device-service"
import { createAttachPool } from "./attach-pool"
import { LookupFenceRefused } from "./ports"
import { openSessionWatch } from "./remote-watch"
import { closingPorts } from "./testing/closing-ports"

const sessionsPort = closingPorts()

// #17312: a previous test can still schedule the same delay. Observe real timers only in
// work started by this fixture, and require explicit cancellation rather than natural expiry.
function observeTimers() {
  const scope = new AsyncLocalStorage<boolean>()
  const schedule = globalThis.setTimeout
  const cancel = globalThis.clearTimeout
  const pending = new Map<ReturnType<typeof setTimeout>, number>()
  let onNext: (() => void) | undefined
  globalThis.setTimeout = new Proxy(schedule, {
    apply(fn, receiver, args) {
      const handle = Reflect.apply(fn, receiver, args)
      if (scope.getStore()) {
        pending.set(handle, args[1] ?? 0)
        onNext?.()
        onNext = undefined
      }
      return handle
    },
  })
  globalThis.clearTimeout = new Proxy(cancel, {
    apply(fn, receiver, args) {
      pending.delete(args[0])
      return Reflect.apply(fn, receiver, args)
    },
  })
  return {
    run: <T>(start: () => T) => scope.run(true, start),
    delays: () => [...pending.values()].sort((a, b) => a - b),
    next: () =>
      new Promise<void>((resolve) => {
        onNext = resolve
      }),
    [Symbol.dispose]() {
      scope.disable()
      globalThis.setTimeout = schedule
      globalThis.clearTimeout = cancel
      for (const handle of pending.keys()) cancel(handle)
    },
  }
}

describe("remote watch and attach pool timer cleanup", () => {
  test("#given abort races listener registration #when watch backoff starts #then the retry timer clears immediately", async () => {
    using timers = observeTimers()
    const controller = new AbortController()
    const { signal } = controller
    signal.addEventListener = new Proxy(signal.addEventListener, {
      apply(listen, receiver, args) {
        controller.abort()
        return Reflect.apply(listen, receiver, args)
      },
    })

    const retry = timers.run(() => abortableRetryDelay(1_000, signal))
    expect(signal.aborted).toBe(true)
    expect(timers.delays()).toEqual([])
    await awaitWithinTestBudget(retry, "retry aborted during listener registration")
  })

  test("#given a watch stopped during re-attach backoff #when stop() runs #then the delay signal aborts immediately and no further attach runs", async () => {
    const detached = Promise.withResolvers<string>()
    let holds = 0
    const delaying = Promise.withResolvers<AbortSignal | undefined>()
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
                detached: detached.promise,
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
            delaying.resolve(signal)
            const cancel = () => {
              delayCancelled = true
              resolve()
            }
            if (signal?.aborted) cancel()
            else signal?.addEventListener("abort", cancel, { once: true })
          }),
      },
      "dev-1",
      "sess-1",
      { record: () => {} },
    )
    expect(started.kind).toBe("ok")
    if (started.kind !== "ok") return

    detached.resolve("connection_lost")
    const delaySignal = await awaitWithinTestBudget(delaying.promise, "watch backoff")
    expect(delaySignal).toBeDefined()
    expect(delaySignal?.aborted).toBe(false)

    started.watch.stop()
    expect(delaySignal?.aborted).toBe(true)
    expect(delayCancelled).toBe(true)
    expect(await started.watch.ended).toBe("stopped")
    expect(holds).toBe(2)
  })

  test("#given a watch stopped during locate LookupFenceRefused backoff #when stop() runs #then the relocate delay aborts immediately", async () => {
    const detached = Promise.withResolvers<string>()
    const delaying = Promise.withResolvers<AbortSignal | undefined>()
    let locates = 0

    const started = await openSessionWatch(
      {
        hold: async () => ({
          session: {
            key: "sess-1",
            attached: {
              detached: detached.promise,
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
            delaying.resolve(signal)
            signal?.addEventListener("abort", () => resolve(), { once: true })
          }),
      },
      "dev-1",
      "sess-1",
      { record: () => {} },
    )
    expect(started.kind).toBe("ok")
    if (started.kind !== "ok") return

    detached.resolve("session_closed")
    const delaySignal = await awaitWithinTestBudget(delaying.promise, "watch backoff")
    expect(delaySignal).toBeDefined()
    expect(locates).toBe(1)

    started.watch.stop()
    expect(delaySignal?.aborted).toBe(true)
    expect(await started.watch.ended).toBe("stopped")
    expect(locates).toBe(1)
  })

  test("#given an idle pooled attach #when attached.detached resolves before idleMs #then its idle timer is cleared immediately", async () => {
    using timers = observeTimers()
    const detachers = Array.from({ length: 10 }, () => Promise.withResolvers<string>())
    const pool = createAttachPool(
      async () => ({}) as never,
      async (_conn, _device, sid) => ({
        key: sid,
        attached: {
          detached: detachers[Number(sid)].promise,
          onEvent: () => () => {},
          detach: async () => {},
        } as never,
      }),
      600_000,
    )
    for (const index of detachers.keys()) {
      const held = await timers.run(() => pool.hold("dev-1", String(index)))
      timers.run(held.release)
    }
    expect(timers.delays()).toEqual(Array(10).fill(600_000))

    for (const detached of detachers) detached.resolve("closed")
    await Promise.all(detachers.map((detached) => detached.promise))
    expect(timers.delays()).toEqual([])
  })

  test("#given default retryDelay and a pending lookup #when the watch stops and the port closes #then each clears only its own timer", async () => {
    using timers = observeTimers()
    const detached = Promise.withResolvers<string>()
    let attachCalls = 0
    const fakeConn = {
      takesSingleLocate: true,
      closed: new Promise<void>(() => {}),
      locate: async () => ({ key: "k-1" }),
      attach: async () => {
        if (++attachCalls > 1) throw new Error("transient_down")
        return { detached: detached.promise, onEvent: () => () => {}, detach: async () => {} }
      },
    }
    const port = sessionsPort({
      version: "test",
      lookupCapMs: 60_000,
      connect: async () => ({ conn: fakeConn as never, owned: false }),
    })
    const started = await timers.run(() => port.watch("dev-1", "sess-1", { record: () => {} }))
    expect(started.kind).toBe("ok")
    if (started.kind !== "ok") return
    const looked = await timers.run(() => port.lookup?.("dev-1", "dur-1"))
    expect(looked?.kind).toBe("found")
    expect(timers.delays()).toEqual([240_000])

    const retry = timers.next()
    detached.resolve("connection_lost")
    await awaitWithinTestBudget(retry, "first reattach timer")
    expect(attachCalls).toBe(2)
    using unrelated = setTimeout(() => {}, 1_000)
    expect(timers.delays()).toEqual([1_000, 240_000])
    timers.run(started.watch.stop)
    expect(timers.delays()).toEqual([240_000])
    expect(await started.watch.ended).toBe("stopped")
    await timers.run(() => port.close?.())
    expect(timers.delays()).toEqual([])
    expect(unrelated.hasRef()).toBe(true)
  })

  test("#given a hung single-probe locate #when the port closes #then both the lookup cap and settle bound clear immediately", async () => {
    using timers = observeTimers()
    const locating = Promise.withResolvers<void>()
    const fakeConn = {
      takesSingleLocate: true,
      closed: new Promise<void>(() => {}),
      locate: () => {
        locating.resolve()
        return new Promise(() => {})
      },
    }
    const port = sessionsPort({
      version: "test",
      lookupCapMs: 5_000,
      connect: async () => ({ conn: fakeConn as never, owned: false }),
    })
    const lookup = timers.run(() => port.lookup?.("dev-1", "dur-hung"))
    await awaitWithinTestBudget(locating.promise, "single-probe locate")
    expect(timers.delays()).toEqual([5_000, 20_000])
    await timers.run(() => port.close?.())
    expect(timers.delays()).toEqual([])
    expect(await lookup).toEqual({ kind: "silent", reason: "lookup_timeout" })
  })

  test("#given a completed lookup #when the connection closes #then its expiry timer clears immediately", async () => {
    using timers = observeTimers()
    const closed = Promise.withResolvers<void>()
    const fakeConn = { takesSingleLocate: true, closed: closed.promise, locate: async () => ({ key: "k-2" }) }
    const port = sessionsPort({
      version: "test",
      lookupCapMs: 5_000,
      connect: async () => ({ conn: fakeConn as never, owned: false }),
    })
    const looked = await timers.run(() => port.lookup?.("dev-1", "dur-2"))
    expect(looked?.kind).toBe("found")
    expect(timers.delays()).toEqual([20_000])
    closed.resolve()
    await closed.promise
    expect(timers.delays()).toEqual([])
  })
})
