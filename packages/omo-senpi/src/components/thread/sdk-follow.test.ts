import { afterEach, describe, expect, test } from "bun:test"

import type { Timers } from "@oh-my-opencode/device-service-core/device-service"

import { assembleOmoSdk } from "../omo-sdk/assembly"
import type { FollowEvent, FollowOpts, RemoteStream } from "../remote/types"
import { B_ROW, createRemoteThreadFixture } from "./thread-remote-fixture"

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

  test("#given sendAndFollow to a session on this device #then it ends local_only and nothing is sent", async () => {
    const { root, follows, store } = world([])
    expect(await drain(root.threads.sendAndFollow({ thread: "dur-local", message: "status?" }))).toMatchObject([
      { kind: "end", failure: { code: "local_only" } },
    ])
    expect(await store.list({ target_durable_id: "dur-local" })).toEqual([])
    expect(follows).toEqual([])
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

  test("#given a session on this device #then it ends local_only and no follow is opened", async () => {
    const { root, follows } = world([])
    expect(await drain(root.threads.follow({ thread: "dur-local" }))).toMatchObject([
      { kind: "end", failure: { code: "local_only" } },
    ])
    expect(follows).toEqual([])
  })
})
