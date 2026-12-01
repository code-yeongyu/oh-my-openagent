import { afterEach, describe, expect, test } from "bun:test"

import type { Timers } from "@oh-my-opencode/device-service-core/device-service"

import { assembleOmoSdk } from "../omo-sdk/assembly"
import { scriptedAttach } from "../remote/testing/scripted-attach"
import type { FollowEvent, FollowOpts, JsonObject, RemoteStream, SendReceipt, ThreadHandle } from "../remote/types"
import { B_ROW, createRemoteThreadFixture } from "./thread-remote-fixture"
import type { ThreadHost } from "./tools/ports"

// #15974: threads.follow on the omo SDK root is the remote module's sessions.follow on the thread the one resolution
// names, as the root's stream: its events, then one terminal event. Stopping it, by stop(), the caller's signal or its
// deadline, stops the remote follow, which detaches the attach it opened. Time is a virtual clock; nothing sleeps.

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

function virtualClock() {
  let now = 1_000_000
  const timers = new Set<{ readonly at: number; readonly fire: () => void }>()
  const clock: Timers = {
    now: () => now,
    after: (ms, fire) => {
      const timer = { at: now + ms, fire }
      timers.add(timer)
      return () => {
        timers.delete(timer)
      }
    },
  }
  const advance = (ms: number): void => {
    now += ms
    for (const timer of [...timers].filter((candidate) => candidate.at <= now)) {
      timers.delete(timer)
      timer.fire()
    }
  }
  return { clock, advance }
}

type Follow = { readonly thread: string; readonly opts: FollowOpts | undefined; stopped: boolean }

// A remote follow that sends `events` and then waits, ending only when its signal or stop() ends it.
function world(events: readonly FollowEvent[], then: "end" | "hold" = "end") {
  const a = account({ rows: [B_ROW] })
  const s = surface(a.remote)
  const follows: Follow[] = []
  const follow = (thread: string, opts?: FollowOpts): RemoteStream<FollowEvent> => {
    const opened: Follow = { thread, opts, stopped: false }
    follows.push(opened)
    let wake: () => void = () => undefined
    const ended = new Promise<void>((resolve) => {
      wake = resolve
    })
    opts?.signal?.addEventListener("abort", () => wake(), { once: true })
    return {
      stop: () => {
        opened.stopped = true
        wake()
      },
      async *[Symbol.asyncIterator]() {
        yield* events
        if (then === "end") return yield { kind: "end", outcome: { reason: "settled", text: "done" } }
        await ended
        yield { kind: "failed", failure: { kind: "error", code: "cancelled", message: "stopped", next_action: "x" } }
      },
    }
  }
  const remote = { ...a.remote, client: { ...a.remote.client, sessions: { ...a.remote.client.sessions, follow } } }
  const sends = () => a.sent.filter((entry) => (entry as { rpc?: { type?: unknown } }).rpc?.type === "prompt").length
  const time = virtualClock()
  const root = assembleOmoSdk(
    {
      agentDir: s.agentDir,
      cwd: process.cwd(),
      uid: 501,
      user: "qa",
      ports: { host: s.host, store: s.store, remote, remoteTimers: time.clock },
    },
    {},
  )
  return { root, follows, time, sends, store: s.store }
}

// #14931: a session on this device, followed through its own engine. The host attaches it (ThreadHost.attachSession,
// the engine's operator endpoint); the account's remote follow is never opened. `account: false` builds a root with no
// account at all, which still reaches this device's sessions.
function localWorld(options: { readonly account?: false } = {}) {
  const a = account({ rows: [B_ROW] })
  const s = surface(a.remote)
  const attaches: { readonly target: unknown; readonly script: ReturnType<typeof scriptedAttach> }[] = []
  const host: ThreadHost = {
    ...s.host,
    attachSession: async (target) => {
      const script = scriptedAttach({ device: target.device, session: target.sessionId })
      attaches.push({ target, script })
      return script.attach
    },
  }
  const remoteFollows: string[] = []
  const remote = {
    ...a.remote,
    client: {
      ...a.remote.client,
      sessions: {
        ...a.remote.client.sessions,
        follow: (thread: ThreadHandle, opts?: FollowOpts) => {
          remoteFollows.push(thread)
          return a.remote.client.sessions.follow(thread, opts)
        },
      },
    },
  }
  const time = virtualClock()
  const root = assembleOmoSdk(
    {
      agentDir: s.agentDir,
      cwd: process.cwd(),
      uid: 501,
      user: "qa",
      ports: {
        host,
        store: s.store,
        ...(options.account === false ? {} : { remote }),
        remoteTimers: time.clock,
      },
    },
    {},
  )
  // The scripted engine of the one attach this world opened, once it is open.
  const engine = () => {
    const opened = attaches[0]
    if (opened === undefined) throw new Error("no attach was opened on this device")
    return opened.script
  }
  return { root, attaches, remoteFollows, time, engine, store: s.store }
}

const turnRecords = (delta: string, clientMessageId?: string): JsonObject[] => {
  const id: JsonObject = clientMessageId === undefined ? {} : { clientMessageId }
  return [
    { type: "agent_start", runId: "run-1" },
    { type: "turn_start", ...id },
    { type: "message_update", ...id, message: {}, assistantMessageEvent: { type: "text_delta", delta } },
    { type: "agent_end", messages: [], willRetry: false, ...id },
    { type: "agent_settled" },
  ]
}

async function drain(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const events: unknown[] = []
  for await (const event of stream) events.push(event)
  return events
}

describe("threads.follow on the root (#15974)", () => {
  test("#given a session on another device #then its events stream and its end is the one terminal event", async () => {
    const { root, follows } = world([
      { kind: "text", delta: "do" },
      { kind: "text", delta: "ne" },
    ])
    expect(await drain(root.threads.follow({ thread: "dur-on-b" }))).toEqual([
      { kind: "event", event: { kind: "text", delta: "do" } },
      { kind: "event", event: { kind: "text", delta: "ne" } },
      { kind: "end", outcome: { reason: "settled", text: "done" } },
    ])
    expect(follows.map((follow) => follow.thread)).toEqual(["b/rk-on-b"])
  })

  test("#given from #then the remote follow is anchored on that send's delivery id", async () => {
    const { root, follows } = world([])
    await drain(root.threads.follow({ thread: "dur-on-b", from: { thread: "dur-on-b", delivery_id: "d-1" } }))
    expect(follows[0]?.opts?.from).toMatchObject({ delivery_id: "d-1" })
  })

  test("#given a follow in progress #when stop() is called #then it ends cancelled and the remote follow is stopped", async () => {
    const { root, follows } = world([{ kind: "text", delta: "x" }], "hold")
    const stream = root.threads.follow({ thread: "dur-on-b" })
    const events: unknown[] = []
    for await (const event of stream) {
      events.push(event)
      if (events.length === 1) stream.stop()
    }
    expect(events.at(-1)).toEqual({ kind: "end", cancelled: true })
    expect(follows[0]?.stopped).toBe(true)
  })

  test("#given a deadline that passes while the turn runs #then it ends with timeout and the remote follow is stopped", async () => {
    const { root, follows, time } = world([{ kind: "text", delta: "x" }], "hold")
    const events: unknown[] = []
    for await (const event of root.threads.follow({ thread: "dur-on-b" }, { deadline_ms: 1_000 })) {
      events.push(event)
      if (events.length === 1) time.advance(1_001)
    }
    expect(events.at(-1)).toMatchObject({ kind: "end", failure: { code: "timeout" } })
    expect(follows[0]?.stopped).toBe(true)
  })

  test("#given a signal that has already aborted #then it ends cancelled and no follow is opened", async () => {
    const { root, follows } = world([])
    const controller = new AbortController()
    controller.abort()
    expect(await drain(root.threads.follow({ thread: "dur-on-b" }, { signal: controller.signal }))).toMatchObject([
      { kind: "end", failure: { code: "cancelled" } },
    ])
    expect(follows).toEqual([])
  })

  test("#given sendAndFollow to another device #then its receipt comes first, then the turn's events and its end, and one prompt was sent", async () => {
    const { root, follows, sends } = world([{ kind: "text", delta: "done" }])
    const events = await drain(root.threads.sendAndFollow({ thread: "dur-on-b", message: "status?" }))
    expect(events[0]).toMatchObject({ kind: "event", event: { kind: "receipt", receipt: { thread: "b/rk-on-b" } } })
    expect(events.slice(1)).toEqual([
      { kind: "event", event: { kind: "text", delta: "done" } },
      { kind: "end", outcome: { reason: "settled", text: "done" } },
    ])
    expect(sends()).toBe(1)
    expect(follows).toHaveLength(1)
  })


  test("#given sendAndFollow to another device #then the remote follow opens with the send's receipt promised, so it ends on that send's own turn", async () => {
    const { root, follows } = world([{ kind: "text", delta: "done" }])
    const events = await drain(root.threads.sendAndFollow({ thread: "dur-on-b", message: "status?" }))
    const receipt = (events[0] as { event: { receipt: SendReceipt } }).event.receipt
    expect(receipt).toMatchObject({ thread: "b/rk-on-b" })
    expect(await follows[0]?.opts?.from).toEqual(receipt)
  })

  test("#given sendAndFollow whose send is refused #then the refusal ends the stream and the follow is stopped", async () => {
    const { root, follows, sends } = world([], "hold")
    expect(
      await drain(
        root.threads.sendAndFollow({
          thread: "dur-on-b",
          message: "x",
          author: { platform_user_id: "u", display: "U" },
        }),
      ),
    ).toMatchObject([{ kind: "end", failure: { code: "invalid_arguments" } }])
    expect(sends()).toBe(0)
    expect(follows[0]?.stopped).toBe(true)
  })

})

describe("threads.follow and sendAndFollow on this device (#14931)", () => {
  test("#given a session on this device #then its turn streams through the host's attach of it, never the remote follow, and the attach is released at the end", async () => {
    const { root, attaches, remoteFollows, engine } = localWorld()
    const events = root.threads.follow({ thread: "dur-local" })[Symbol.asyncIterator]()
    expect((await events.next()).value).toEqual({ kind: "event", event: { kind: "waiting", state: "idle" } })
    engine().push(turnRecords("done"))
    const rest: unknown[] = []
    for (let next = await events.next(); next.done !== true; next = await events.next()) rest.push(next.value)
    expect(rest).toEqual([
      { kind: "event", event: { kind: "waiting", state: "turn_running" } },
      { kind: "event", event: { kind: "text", delta: "done" } },
      { kind: "end", outcome: { reason: "settled", text: "done", turn_id: "run-1" } },
    ])
    expect(attaches.map((opened) => opened.target)).toEqual([
      expect.objectContaining({ sessionId: "route-local", durableId: "dur-local" }),
    ])
    expect(remoteFollows).toEqual([])
    expect(engine().ended()).toBe("detached")
  })

  test("#given a root with no account #then a session on this device is still followed", async () => {
    const { root, engine } = localWorld({ account: false })
    const events = root.threads.follow({ thread: "dur-local" })[Symbol.asyncIterator]()
    expect((await events.next()).value).toEqual({ kind: "event", event: { kind: "waiting", state: "idle" } })
    engine().push(turnRecords("here"))
    const rest: unknown[] = []
    for (let next = await events.next(); next.done !== true; next = await events.next()) rest.push(next.value)
    expect(rest.at(-1)).toEqual({ kind: "end", outcome: { reason: "settled", text: "here", turn_id: "run-1" } })
  })

  test("#given sendAndFollow to a session on this device #then the receipt comes first and the follow ends on that send's own turn", async () => {
    const { root, engine, remoteFollows, store } = localWorld()
    const events = root.threads.sendAndFollow({ thread: "dur-local", message: "status?" })[Symbol.asyncIterator]()
    const receipt = (await events.next()).value
    expect(receipt).toMatchObject({ kind: "event", event: { kind: "receipt", receipt: { thread: "dur-local" } } })
    const deliveryId = String((receipt as { event: { receipt: { delivery_id?: string } } }).event.receipt.delivery_id)
    expect((await store.list({ target_durable_id: "dur-local" })).map((row) => row.delivery_id)).toEqual([deliveryId])
    // Another input's turn first: it is not this send's, so it never ends the follow.
    engine().push(turnRecords("not mine", "someone-else"))
    engine().push(turnRecords("mine", deliveryId))
    const rest: unknown[] = []
    for (let next = await events.next(); next.done !== true; next = await events.next()) rest.push(next.value)
    // The fixture's session takes the delivery into its inbox, so the receipt's lane is queued and the follow says so first.
    expect(rest).toEqual([
      { kind: "event", event: { kind: "waiting", state: "queued" } },
      { kind: "event", event: { kind: "waiting", state: "turn_running" } },
      { kind: "event", event: { kind: "text", delta: "mine" } },
      { kind: "end", outcome: { reason: "settled", text: "mine" } },
    ])
    expect(remoteFollows).toEqual([])
  })

  test("#given a follow on this device #when stop() is called #then it ends cancelled and the attach is released", async () => {
    const { root, engine } = localWorld()
    const stream = root.threads.follow({ thread: "dur-local" })
    const events: unknown[] = []
    for await (const event of stream) {
      events.push(event)
      if (events.length === 1) stream.stop()
    }
    expect(events.at(-1)).toEqual({ kind: "end", cancelled: true })
    expect(engine().ended()).toBe("detached")
  })

  test("#given a follow on this device #when the caller's signal aborts #then it ends cancelled and the attach is released", async () => {
    const { root, engine } = localWorld()
    const controller = new AbortController()
    const events: unknown[] = []
    for await (const event of root.threads.follow({ thread: "dur-local" }, { signal: controller.signal })) {
      events.push(event)
      if (events.length === 1) controller.abort()
    }
    expect(events.at(-1)).toMatchObject({ kind: "end", failure: { code: "cancelled" } })
    expect(engine().ended()).toBe("detached")
  })

  test("#given a follow on this device #when deadline_ms passes on the virtual clock #then it ends with timeout and the attach is released", async () => {
    const { root, engine, time } = localWorld()
    const events: unknown[] = []
    for await (const event of root.threads.follow({ thread: "dur-local" }, { deadline_ms: 1_000 })) {
      events.push(event)
      if (events.length === 1) time.advance(1_001)
    }
    expect(events.at(-1)).toMatchObject({ kind: "end", failure: { code: "timeout" } })
    expect(engine().ended()).toBe("detached")
  })
})
