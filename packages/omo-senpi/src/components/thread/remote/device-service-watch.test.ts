import { fakeRemoteClient } from "../thread-remote-fixture"
import { describe, expect, jest, onTestFinished, spyOn, test } from "bun:test"
import {
  LocalApiError,
  type CommandResult,
  type DeviceService,
  type RemoteAttach,
} from "@oh-my-opencode/device-service-core/device-service"
import { closingPorts } from "./testing/closing-ports"
import type { JsonObject, RemoteResync, RemoteSessionRow, RemoteThreadSurface, RemoteWatchHandlers } from "./ports"
import { followRemote } from "./follow-remote"

type AttachEvent = Parameters<Parameters<RemoteAttach["onEvent"]>[0]>[0]
type AttachRecord = Extract<AttachEvent, { readonly kind: "records" }>["records"][number]

// The device service's account side for one remote session: each attach replays its history from its latest snapshot
// to a new listener (as remote-attach.ts does), `get_state` answers the engine's current state, and closing the
// connection ends every attach on it with "closed".
function fakeDevice(
  engine: { state: JsonObject; failures?: number; commands?: string[] },
  options: {
    readonly snapshotAfterAttach?: boolean
    readonly soloHeld?: Promise<void>
    readonly onAttach?: (key: string) => void
    readonly onStateRead?: () => void
  } = {},
) {
  const attaches: string[] = []
  const live: Array<{
    readonly id: string
    readonly emit: (event: AttachEvent) => void
    readonly end: (reason: string) => void
    readonly detached: Promise<string>
    readonly detachCalled: Promise<void>
    detaches: number
  }> = []
  const connections: Array<() => void> = []
  let connects = 0
  const locate: { key?: string } = {}
  const soloSent = Promise.withResolvers<void>()
  const missing = new Set<string>()
  const dial = async (): Promise<DeviceService> => {
    connects += 1
    let close!: () => void
    const closed = new Promise<void>((resolve) => {
      close = resolve
    })
    connections.push(() => close())
    const mine: typeof live = []
    void closed.then(() =>
      queueMicrotask(() => {
        for (const attach of mine) attach.end("closed")
      }),
    )
    const service = {
      closed,
      close,
      ...(options.soloHeld === undefined ? {} : { takesSingleLocate: true }),
      locate: async (_device: string, _id: string, opts?: { readonly single?: boolean }) => {
        if (opts?.single === true) {
          soloSent.resolve()
          await options.soloHeld
          throw new LocalApiError("session_not_found", "no such session on the solo device")
        }
        if (locate.key === undefined) throw new LocalApiError("session_not_found", "gone")
        return { key: locate.key }
      },
      attach: async (_device: string, sessionId: string) => {
        attaches.push(sessionId)
        options.onAttach?.(sessionId)
        if (missing.has(sessionId)) throw new LocalApiError("session_not_found", "not listed")
        const history: AttachEvent[] =
          options.snapshotAfterAttach === true
            ? []
            : [
                {
                  kind: "snapshot",
                  snapshot: {
                    attach_id: 1,
                    cursor: { marker_id: "m", last_entry_id: null },
                    state: { durableSessionId: "dur-1" },
                    entries: [],
                    history_truncated: false,
                    oldest_entry_id: null,
                  },
                },
              ]
        const listeners = new Set<(event: AttachEvent) => void>()
        let finish!: (reason: string) => void
        const detached = new Promise<string>((resolve) => {
          finish = resolve
        })
        let ended = false
        let detachCalled!: () => void
        const entry = {
          id: sessionId,
          detached,
          detaches: 0,
          detachCalled: new Promise<void>((resolve) => {
            detachCalled = resolve
          }),
          emit: (event: AttachEvent) => {
            if (event.kind === "snapshot") history.length = 0
            history.push(event)
            for (const listener of [...listeners]) listener(event)
          },
          end: (reason: string) => {
            if (ended) return
            ended = true
            listeners.clear()
            finish(reason)
          },
        }
        live.push(entry)
        mine.push(entry)
        return {
          onEvent: (listener: (event: AttachEvent) => void) => {
            for (const event of history) listener(event)
            if (!ended) listeners.add(listener)
            return () => {
              listeners.delete(listener)
            }
          },
          detached,
          detach: async () => {
            entry.detaches += 1
            detachCalled()
            entry.end("detached")
          },
          command: async (rpc: JsonObject): Promise<CommandResult> => {
            engine.commands?.push(String(rpc["type"]))
            options.onStateRead?.()
            if ((engine.failures ?? 0) > 0) {
              engine.failures = (engine.failures ?? 0) - 1
              return {
                outcome: {
                  type: "event",
                  kind: "session.command_state",
                  command_id: "c",
                  state: "engine_refused",
                  reason: "engine_failed",
                  retryable: false,
                },
              } as unknown as CommandResult
            }
            return {
              outcome: {
                type: "event",
                kind: "session.command_state",
                command_id: "c",
                state: "engine_applied",
                retryable: false,
              },
              response: { type: "response", success: true, data: engine.state },
            } as unknown as CommandResult
          },
        } as unknown as RemoteAttach
      },
    } as unknown as DeviceService
    return service
  }
  const current = () => {
    const attach = live.at(-1)
    if (attach === undefined) throw new Error("nothing is attached")
    return attach
  }
  const snapshot = (attachId: number) =>
    current().emit({
      kind: "snapshot",
      snapshot: {
        attach_id: attachId,
        cursor: { marker_id: "m", last_entry_id: null },
        state: {},
        entries: [],
        history_truncated: false,
        oldest_entry_id: null,
      },
    })
  const records = (attachId: number, records: readonly Readonly<Record<string, string>>[], seqs?: number[]) =>
    current().emit({ kind: "records", attach_id: attachId, records, ...(seqs === undefined ? {} : { seqs }) })
  const connect = async () => ({ conn: await dial(), owned: true as const })
  return {
    soloSent: soloSent.promise,
    connect,
    attaches,
    live,
    locate,
    missing,
    current,
    snapshot,
    records,
    connections,
    connects: () => connects,
  }
}

// Each handler call lands in `log`; `until(n)` waits (bounded) for the n-th, subscribed before the trigger fires.
function recorder() {
  const log: string[] = []
  const waiters: Array<{ readonly n: number; readonly resolve: () => void }> = []
  const note = (line: string) => {
    log.push(line)
    for (const waiter of [...waiters])
      if (log.length >= waiter.n) {
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve()
      }
  }
  const until = (n: number): Promise<void> => {
    if (log.length >= n) return Promise.resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    const reached = new Promise<void>((resolve) => waiters.push({ n, resolve }))
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`waited 5s for ${n} watch events, saw ${JSON.stringify(log)}`)), 5_000)
    })
    return Promise.race([reached, bound]).finally(() => clearTimeout(timer))
  }
  const resynced = (resync: RemoteResync) =>
    note(
      `resync ${resync.from ?? "-"} -> ${resync.state.status} settled=[${resync.settledTurns.join(",")}]${resync.restarted ? " restarted" : ""}`,
    )
  const handlers = {
    record: (record: JsonObject) =>
      note(`record ${String(record["type"])}${typeof record["turnId"] === "string" ? ` ${record["turnId"]}` : ""}`),
    resynced,
    lost: (reason: string) => note(`lost ${reason}`),
  }
  return { log, until, handlers }
}

const RUNNING = { isStreaming: true, currentTurnId: "7", durableSessionId: "dur-1" }
const IDLE = { isStreaming: false, durableSessionId: "dur-1" }
const sessionsPort = closingPorts()
const portOver = (device: ReturnType<typeof fakeDevice>, attachIdleMs?: number, delays: number[] = []) =>
  sessionsPort({
    version: "0.0.0-test",
    connect: device.connect,
    retryDelay: async (ms) => {
      delays.push(ms)
    },
    ...(attachIdleMs === undefined ? {} : { attachIdleMs }),
  })

async function watching(port: ReturnType<typeof portOver>, handlers: RemoteWatchHandlers, baseline = true) {
  const watched = await port.watch("b", "s1", handlers, { baseline })
  if (watched.kind !== "ok") throw new Error(`watch refused: ${watched.reason}`)
  return watched.watch
}

describe("device-service adapter: following a session's records", () => {
  test.each(["record", "status"])(
    "#given a batch #when the %s handler stops the watch #then the batch ends at that callback",
    async (stopAt) => {
      const device = fakeDevice({ state: IDLE })
      const seen: string[] = []
      const watch = await watching(portOver(device), {
        record: (record) => {
          seen.push(String(record["type"]))
          if (stopAt === "record") watch.stop()
        },
        status: ({ to }) => {
          seen.push(to)
          if (stopAt === "status") watch.stop()
        },
      })

      device.records(1, [{ type: "agent_start" }, { type: "message_update" }])

      expect(await watch.ended).toBe("stopped")
      expect(seen).toEqual(stopAt === "record" ? ["agent_start"] : ["agent_start", "running"])
    },
  )

  test.each(["succeeds", "fails"])(
    "#given two watches #when one stops before a replacement attach %s #then only the live watch recovers",
    async (outcome) => {
      const commands: string[] = []
      let firstReplacement = true
      const onAttach = (key: string) => {
        if (key !== "replacement" || !firstReplacement) return
        firstReplacement = false
        first.stop()
        if (outcome === "fails") throw new Error("connection lost")
      }
      const device = fakeDevice({ state: IDLE, commands }, { onAttach })
      const port = portOver(device, 0)
      const stopped = recorder()
      const live = recorder()
      const first = await watching(port, stopped.handlers, false)
      const second = await watching(port, live.handlers, false)
      device.locate.key = "replacement"

      const recovered = live.until(outcome === "fails" ? 2 : 1)
      device.current().end("session_replaced")
      await recovered
      second.stop()
      await device.current().detachCalled

      expect(await first.ended).toBe("stopped")
      expect(stopped.log).toEqual([])
      expect(live.log.at(-1)).toBe("resync - -> idle settled=[] restarted")
      expect(commands).toEqual(["get_state"])
    },
  )

  test("#given an attach with history #when b's session is watched #then only records written after go to the handler, none after stop, and ended settles stopped", async () => {
    const device = fakeDevice({ state: IDLE })
    const watch = await watching(portOver(device), recorder().handlers, false)
    const seen = recorder()
    const second = await watching(portOver(device), seen.handlers, false)
    device.records(1, [{ type: "new" }])
    await seen.until(1)
    second.stop()
    device.records(1, [{ type: "after-stop" }])
    watch.stop()
    expect([seen.log, await second.ended]).toEqual([["record new"], "stopped"])
  })
})

describe("watch v2 (#12719): a remote session followed across drops, restarts and backlogs", () => {
  test("#given a turn running #when the relay re-establishes the attach while it settles #then one resync reports the turn once, and its late agent_settled is not reported again", async () => {
    const engine = { state: RUNNING as JsonObject }
    const device = fakeDevice(engine)
    const seen = recorder()
    const watch = await watching(portOver(device), seen.handlers)
    expect(watch.initial).toMatchObject({ status: "running", currentTurnId: "7", durableSessionId: "dur-1" })
    engine.state = IDLE
    device.snapshot(2)
    await seen.until(1)
    device.records(2, [
      { type: "agent_settled", turnId: "7" },
      { type: "agent_start", turnId: "8" },
      { type: "agent_settled", turnId: "8" },
    ])
    await seen.until(3)
    watch.stop()
    expect(seen.log).toEqual(["resync running -> idle settled=[7]", "record agent_start 8", "record agent_settled 8"])
  })

  // Live relay (2026-11-07): an attach's first snapshot arrives after session.attach answers, so no listener's replay holds it.
  test("#given an attach whose first snapshot arrives after the watch started #when it arrives #then it only positions the watch: no resync, and the records after it arrive", async () => {
    const device = fakeDevice({ state: IDLE }, { snapshotAfterAttach: true })
    const seen = recorder()
    const watch = await watching(portOver(device), seen.handlers)
    device.snapshot(1)
    device.records(1, [{ type: "agent_start" }])
    await seen.until(1)
    watch.stop()
    expect(seen.log).toEqual(["record agent_start"])
  })

  test("#given records carrying stream seqs, with gaps, and records with none #when a seq repeats within the attach #then the repeat is dropped and every other record arrives once", async () => {
    const device = fakeDevice({ state: IDLE })
    const seen = recorder()
    const watch = await watching(portOver(device), seen.handlers)
    device.records(1, [{ type: "a" }, { type: "b" }], [3, 9])
    device.records(1, [{ type: "b" }, { type: "c" }], [9, 12])
    device.records(1, [{ type: "d" }])
    await seen.until(4)
    watch.stop()
    expect(seen.log).toEqual(["record a", "record b", "record c", "record d"])
  })

  test("#given a new snapshot and an overflow #when its retained status repeats #then it follows the resync once", async () => {
    const device = fakeDevice({ state: IDLE })
    const seen = recorder()
    const watch = await watching(portOver(device), seen.handlers)
    const status = { type: "session_status", status: "idle" }
    const batch = [...Array.from({ length: 256 }, () => ({ type: "message_update" })), status]
    device.snapshot(2)
    device.records(
      2,
      batch,
      batch.map((_, index) => index + 1),
    )
    device.records(2, [status, { type: "agent_start", turnId: "8" }], [257, 258])
    await seen.until(3)
    watch.stop()
    expect(seen.log).toEqual(["resync idle -> idle settled=[]", "record session_status", "record agent_start 8"])
  })

  test("#given the local device service restarts #when its connection closes #then the watch says lost once, reconnects, re-attaches and resyncs, and does not end", async () => {
    const engine = { state: RUNNING as JsonObject }
    const device = fakeDevice(engine)
    const seen = recorder()
    const port = portOver(device)
    const watch = await watching(port, seen.handlers)
    engine.state = IDLE
    device.connections[0]?.()
    await seen.until(2)
    const pending = await Promise.race([watch.ended, Promise.resolve("still watching")])
    watch.stop()
    expect([seen.log, device.connects(), device.attaches, pending]).toEqual([
      ["lost closed", "resync running -> idle settled=[7]"],
      2,
      ["s1", "s1"],
      "still watching",
    ])
  })

  test("#given the engine restarted and relists the session under a new key #when the attach ends session_replaced #then the watch finds it by its durable id, re-attaches and resyncs once as restarted", async () => {
    const engine = { state: RUNNING as JsonObject }
    const device = fakeDevice(engine)
    const seen = recorder()
    const watch = await watching(portOver(device), seen.handlers)
    engine.state = IDLE
    device.locate.key = "s1-after"
    device.current().end("session_replaced")
    await seen.until(1)
    watch.stop()
    expect([seen.log, device.attaches]).toEqual([["resync running -> idle settled=[7] restarted"], ["s1", "s1-after"]])
  })

  test.each([{ gone: false }, { gone: true }])(
    "#given a session relocated after session_replaced #when its first read fails during a transient detach (gone=$gone) #then the restart survives until the next read",
    async ({ gone }) => {
      let reads = 0
      const device = fakeDevice(
        { state: IDLE, failures: 1 },
        {
          onStateRead: () => {
            reads++
            if (reads === 1) device.current().end("peer_detached")
            if (reads === 2 && gone) {
              delete device.locate.key
              throw new LocalApiError("session_not_found", "replacement gone")
            }
          },
        },
      )
      device.locate.key = "s1-after"
      const seen = recorder()
      const delays: number[] = []
      const watch = await watching(portOver(device, undefined, delays), seen.handlers, false)

      device.current().end("session_replaced")
      if (gone) {
        expect(await watch.ended).toBe("session_replaced")
        expect(seen.log).toEqual(["lost peer_detached"])
      } else {
        await seen.until(2)
        device.snapshot(2)
        await seen.until(3)
        watch.stop()
        expect(seen.log).toEqual([
          "lost peer_detached",
          "resync - -> idle settled=[] restarted",
          "resync idle -> idle settled=[]",
        ])
      }
      expect(device.attaches).toEqual(["s1", "s1-after", "s1-after"])
      expect(delays).toEqual([1_000])
    },
  )

  test.each([
    { reason: "peer_detached", retry: false, loss: "lost peer_detached" },
    { reason: "peer_detached", retry: true, loss: "lost closed" },
    { reason: "session_replaced", retry: false, loss: undefined },
    { reason: "session_closed", retry: false, loss: undefined },
  ])(
    "#given a state read in recovery (retry=$retry) #when $reason races its failure #then one recovery delivers the first replacement record",
    async ({ reason, retry, loss }) => {
      let reads = 0
      const device = fakeDevice(
        { state: IDLE, failures: 1 },
        {
          onStateRead: () => {
            reads++
            if (reads === 1) device.current().end(reason)
            if (reads === 2) {
              device.records(1, [{ type: "agent_start", turnId: "8" }], [1])
              device.records(1, [{ type: "marker" }])
            }
          },
        },
      )
      device.locate.key = "s1-after"
      const seen = recorder()
      const delays: number[] = []
      const watch = await watching(portOver(device, undefined, delays), seen.handlers, false)

      if (retry) device.current().end("closed")
      else device.snapshot(2)
      await seen.until(loss === undefined ? 3 : 4)
      watch.stop()

      expect(seen.log).toEqual([
        ...(loss === undefined ? [] : [loss]),
        `resync - -> idle settled=[]${loss === undefined ? " restarted" : ""}`,
        "record agent_start 8",
        "record marker",
      ])
      expect(device.attaches).toEqual(retry ? ["s1", "s1", "s1"] : ["s1", loss === undefined ? "s1-after" : "s1"])
      expect(reads).toBe(2)
      expect(delays).toEqual(loss === undefined ? [] : [1_000])
    },
  )

  // Review of #12725 at 46c89e3ce1 (MEDIUM): a get_state refusal on a live attach re-held the pooled attach at once and
  // resynced again, with no backoff and a lost line per pass.
  test("#given get_state keeps failing for a reason other than the session being gone #when a resync needs it #then the watch backs off 1 s doubling, says lost once, and resyncs once the device answers", async () => {
    const engine: { state: JsonObject; failures?: number } = { state: RUNNING }
    const device = fakeDevice(engine)
    const seen = recorder()
    const delays: number[] = []
    const watch = await watching(portOver(device, undefined, delays), seen.handlers)
    engine.state = IDLE
    engine.failures = 3
    device.snapshot(2)
    await seen.until(2)
    watch.stop()
    expect([seen.log, delays]).toEqual([
      ["lost engine_failed", "resync running -> idle settled=[7]"],
      [1_000, 2_000, 4_000],
    ])
  })

  // omo#14748 review round 7: an unrelated solo lookup kept the port's fence closed past one cap while the watch
  // recovered, and the refusal (nothing sent) ended the watch session_replaced as if the session were gone.
  test("#given a solo lookup's locate still running on the port #when the watched session is relisted and the fence refuses the first re-locate #then the watch backs off, re-locates once the solo settles, re-attaches and resyncs", async () => {
    const engine = { state: RUNNING as JsonObject }
    let releaseSolo: () => void = () => {}
    const device = fakeDevice(engine, { soloHeld: new Promise<void>((resolve) => (releaseSolo = resolve)) })
    // The port frees its fence after four lookup caps of real time (#16669), so the caps run on a clock the test moves.
    jest.useFakeTimers()
    onTestFinished(() => void jest.useRealTimers())
    const nextTimer = async (arm: () => void): Promise<void> => {
      const before = jest.getTimerCount()
      arm()
      for (let turn = 0; jest.getTimerCount() <= before; turn++) {
        if (turn === 1_000) throw new Error("no timer was armed")
        await Promise.resolve()
      }
    }
    const delays: number[] = []
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: device.connect,
      lookupCapMs: 20,
      retryDelay: async (ms) => {
        delays.push(ms)
        releaseSolo()
      },
    })
    const seen = recorder()
    const watch = await watching(port, seen.handlers)
    const solo = device.soloSent
    const answer = port.lookupAlone?.("c", "0195f0c2-1a2b-7c3d-8e4f-00000000c0a1", 5_000)
    await solo
    jest.advanceTimersByTime(20)
    expect(await answer).toEqual({ kind: "silent", reason: "lookup_timeout" })
    engine.state = IDLE
    device.locate.key = "s1-after"
    await nextTimer(() => device.current().end("session_replaced"))
    jest.advanceTimersByTime(20)
    for (let turn = 0; seen.log.length < 2 && turn < 1_000; turn++) await Promise.resolve()
    watch.stop()
    expect([seen.log, device.attaches, delays]).toEqual([
      ["lost lookup_fence_timeout", "resync running -> idle settled=[7] restarted"],
      ["s1", "s1-after"],
      [1_000],
    ])
    expect(String(await watch.ended)).toBe("stopped")
  })

  test("#given a watch relocated after session_replaced #when the new key is not listed either #then it ends session_replaced, the reason its attach gave", async () => {
    const device = fakeDevice({ state: IDLE })
    const watch = await watching(portOver(device), recorder().handlers)
    device.locate.key = "s1-after"
    device.missing.add("s1-after")
    device.current().end("session_replaced")
    expect([String(await watch.ended), device.attaches]).toEqual(["session_replaced", ["s1", "s1-after"]])
  })

  test.each([
    ["session_closed", "session_closed"],
    ["peer_revoked", "access:peer_revoked"],
  ])(
    "#given the attach ends %s and the session cannot be found again #then the watch ends %s, with no re-attach",
    async (reason, end) => {
      const device = fakeDevice({ state: IDLE })
      const watch = await watching(portOver(device), recorder().handlers)
      device.current().end(reason)
      expect([String(await watch.ended), device.attaches]).toEqual([end, ["s1"]])
    },
  )

  test("#given two watches on one attach #when the first one's handler throws #then only that watch ends listener_failed, and the second keeps receiving on the same attach", async () => {
    const device = fakeDevice({ state: IDLE })
    const port = portOver(device)
    const throwing = await watching(port, {
      ...recorder().handlers,
      record: () => {
        throw new Error("boom")
      },
    })
    const seen = recorder()
    const kept = await watching(port, seen.handlers)
    device.records(1, [{ type: "one" }])
    expect(await throwing.ended).toBe("listener_failed")
    device.records(1, [{ type: "two" }])
    await seen.until(2)
    kept.stop()
    expect([seen.log, device.attaches]).toEqual([["record one", "record two"], ["s1"]])
  })

  test("#given a reused attach #when watches churn #then no extra detach reactions accumulate and both survivors recover", async () => {
    const device = fakeDevice({ state: IDLE })
    const port = portOver(device)
    const stopped = recorder()
    const first = await watching(port, stopped.handlers, false)
    using added = spyOn(device.current().detached, "then")
    first.stop()

    const left = recorder()
    const right = recorder()
    const a = await watching(port, left.handlers, false)
    const b = await watching(port, right.handlers, false)
    for (let i = 0; i < 32; i++) {
      const neighbor = await watching(port, stopped.handlers, false)
      neighbor.stop()
    }

    const recovered = Promise.all([left.until(2), right.until(2)])
    device.current().end("peer_detached")
    await recovered
    a.stop()
    b.stop()

    expect(device.attaches).toEqual(["s1", "s1"])
    expect(stopped.log).toEqual([])
    for (const seen of [left, right]) expect(seen.log).toEqual(["lost peer_detached", "resync - -> idle settled=[]"])
    expect(added.mock.calls.length).toBe(0)
  })

  test("#given two watches holding one attach #when one stops it stays, and when both stop #then the attach is detached", async () => {
    const device = fakeDevice({ state: IDLE })
    const port = portOver(device, 0)
    const first = await watching(port, recorder().handlers)
    const second = await watching(port, recorder().handlers)
    first.stop()
    const afterOne = device.current().detaches
    second.stop()
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      device.current().detachCalled,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("waited 5s, the attach was never detached")), 5_000)
      }),
    ]).finally(() => clearTimeout(timer))
    expect([afterOne, device.current().detaches, device.attaches]).toEqual([0, 1, ["s1"]])
  })

  test("#given a backlog past the queue bound that buries the turn's agent_settled #when it drains #then content is dropped and one resync reports the turn settled", async () => {
    const engine = { state: RUNNING as JsonObject }
    const device = fakeDevice(engine)
    const seen = recorder()
    const watch = await watching(portOver(device), seen.handlers)
    engine.state = IDLE
    device.records(1, [
      ...Array.from({ length: 300 }, () => ({ type: "message_update" })),
      { type: "agent_settled", turnId: "7" },
    ])
    await seen.until(1)
    watch.stop()
    expect(seen.log).toEqual(["resync running -> idle settled=[7]"])
  })

  test("#given two overflows #when the queue drains #then one resync precedes the next live record", async () => {
    const device = fakeDevice({ state: IDLE })
    const seen = recorder()
    const watch = await watching(portOver(device), seen.handlers)
    const backlog = Array.from({ length: 300 }, () => ({ type: "message_update" }))
    device.records(1, backlog)
    device.records(1, backlog)
    device.records(1, [{ type: "agent_start", turnId: "8" }])
    await seen.until(2)
    watch.stop()
    expect(seen.log).toEqual(["resync idle -> idle settled=[]", "record agent_start 8"])
  })

  test("#given `omo remote send` following a turn #when the relay drops before the turn ends #then the follow ends with the drop's reason, typed, instead of waiting through the re-attach", async () => {
    const engine = { state: RUNNING as JsonObject }
    const device = fakeDevice(engine)
    const remote: RemoteThreadSurface = {
      sessions: { ...portOver(device), devices: async () => [{ device: "b", label: "b", online: true }] },
      client: fakeRemoteClient({
        state: () => "connected",
        here: "a",
        devices: () => [{ device: "b", label: "b", online: true }],
      }),
      chain: { stamp: (record) => record },
    }
    const row: RemoteSessionRow = {
      device: "b",
      session_id: "s1",
      title: "",
      project: "",
      path: "",
      state: "idle",
      updated_ms: 0,
    }
    const follow = await followRemote(remote, row, () => {})
    if ("kind" in follow) throw new Error(follow.error.message)
    device.records(1, [{ type: "agent_start" }])
    engine.state = IDLE
    device.current().end("peer_detached")
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      follow.settled,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("waited 5s, never settled"), 5_000)
      }),
    ]).finally(() => clearTimeout(timer))
    follow.stop()
    expect(settled).toBe("peer_detached")
  })
})

// A fake host for the #12777 duplicate: the engine writes each streamed delta to the attach stream, and, while the
// delegated engine connection is attached to a live connection, once more to that connection.
function delegatedHost() {
  // The connection the host's delegated engine connection is attached to; null once that connection closes.
  let delegatedOn: object | null = null
  const listeners = new Set<(event: AttachEvent) => void>()
  let end: (reason: string) => void = () => {}
  const detached = new Promise<string>((resolve) => {
    end = resolve
  })
  const attach = {
    onEvent: (listener: (event: AttachEvent) => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    detached,
    detach: async () => end("detached"),
  } as unknown as RemoteAttach
  const service = () => {
    const entry = { closed: false }
    const svc = {
      attach: async () => attach,
      endpointCommand: async (_device: string, rpc: unknown) => {
        // open_session attaches the host's delegated engine connection to the connection it rode on.
        if ((rpc as { readonly type?: unknown }).type === "open_session") delegatedOn = entry
        return {
          outcome: { type: "event", kind: "session.command_state", command_id: "c", state: "engine_applied" },
          response: { type: "response", command: "open_session", success: true, data: { sessionId: "s-new" } },
        }
      },
      close: () => {
        entry.closed = true
        if (delegatedOn === entry) delegatedOn = null
      },
      closed: new Promise(() => {}),
    } as unknown as DeviceService
    return { service: svc, entry }
  }
  // The engine writes one delta: one copy reaches the attach stream, and a second reaches it through the delegated
  // channel when that channel is attached to the live connection the attach rides.
  const writeDelta = (record: AttachRecord, live: { closed: boolean }) => {
    const copies = delegatedOn === live && !live.closed ? 2 : 1
    for (let i = 0; i < copies; i++)
      for (const listener of [...listeners]) listener({ kind: "records", attach_id: 1, records: [record] })
  }
  // One record that rides the attach stream only: once it arrives, every copy written before it has arrived too.
  const writeSentinel = () => {
    for (const listener of [...listeners]) listener({ kind: "records", attach_id: 1, records: [{ type: "sentinel" }] })
  }
  return { service, writeDelta, writeSentinel, end }
}

describe("device-service adapter: the #12777 duplicate rides the connection open_session used", () => {
  const opened = {
    kind: "ok",
    response: { type: "response", command: "open_session", success: true, data: { sessionId: "s-new" } },
  } as const

  test("#given open_session rides a per-call dialer #when the engine writes one delta #then the watch sees one copy", async () => {
    const host = delegatedHost()
    const live = host.service()
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: live.service, owned: false }),
      dialEndpoint: async () => ({ conn: host.service().service, owned: true }),
    })
    expect(await port.endpointCommand("b", { type: "open_session" })).toEqual(opened)
    const seen = recorder()
    const watched = await port.watch("b", "s1", seen.handlers)
    if (watched.kind !== "ok") throw new Error(`watch refused: ${watched.reason}`)
    host.writeDelta({ type: "delta" }, live.entry)
    host.writeSentinel()
    await seen.until(2)
    expect(seen.log).toEqual(["record delta", "record sentinel"])
  })

  test("#given open_session rides the shared connection with no per-call dialer #when the engine writes one delta #then the watch sees it twice, pinning that the CLI must use a per-call dialer", async () => {
    const host = delegatedHost()
    const live = host.service()
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: live.service, owned: false }),
    })
    expect(await port.endpointCommand("b", { type: "open_session" })).toEqual(opened)
    const seen = recorder()
    const watched = await port.watch("b", "s1", seen.handlers)
    if (watched.kind !== "ok") throw new Error(`watch refused: ${watched.reason}`)
    host.writeDelta({ type: "delta" }, live.entry)
    host.writeSentinel()
    await seen.until(3)
    expect(seen.log).toEqual(["record delta", "record delta", "record sentinel"])
  })
})
