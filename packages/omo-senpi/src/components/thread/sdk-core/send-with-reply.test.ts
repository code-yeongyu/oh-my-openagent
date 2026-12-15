import { afterEach, expect, test, mock } from "bun:test"
import { personSurface } from "../../remote/person-surface"
import { clientOn, closeClients, fakeClock } from "../../remote/testing/fake-service"
import type { RemoteClient } from "../../remote/client"
import { remoteFailure } from "../../remote/codes"
import { handleOf } from "../../remote/seams"
import type { FollowOpts, SendReceipt, SendRequest, Opts } from "../../remote/types"

afterEach(closeClients)
const surfaceFor = (ports: Pick<RemoteClient["sessions"], "send" | "follow">) => {
  const client = clientOn("unused", fakeClock())
  return personSurface({ ...client, sessions: { ...client.sessions, ...ports } }, "test")
}

const thread = handleOf("dev", "s")
const receipt: SendReceipt = {
  thread,
  device: {
    id: "dev",
    name: "d",
    platform: "linux",
    online: true,
    last_seen_ms: null,
    caps: { attach: true, machine: false, control: false },
  },
  delivery_id: "key",
  lane: "started",
  turn_id: "7",
}
const args = { text: "hello", idempotency_key: "key" }
function watch() {
  const trace: string[] = []
  let observed: Promise<SendReceipt | unknown> | undefined
  const stream = {
    stop: mock(() => {}),
    async *[Symbol.asyncIterator]() {
      yield { kind: "text" as const, delta: "early" }
    },
  }
  const follow = mock((_target: typeof thread, opts?: FollowOpts) => {
    trace.push("watch")
    observed = Promise.resolve(opts?.from).catch((e) => e)
    return stream
  })
  return { trace, follow, stream, observed: () => observed }
}

test("the watch precedes one send and anchors even an early reply on the exact returned receipt", async () => {
  const w = watch(),
    signal = new AbortController().signal
  const send = mock(async (_thread: typeof thread, _args: SendRequest, _opts?: Opts) => {
    w.trace.push("send")
    return { kind: "ok" as const, value: receipt }
  })
  const result = await surfaceFor({ send, follow: w.follow }).sendWithReply(thread, args, { deadlineMs: 91, signal })
  expect(w.trace).toEqual(["watch", "send"])
  expect(send.mock.calls).toEqual([[thread, args, { signal }]])
  expect(w.follow.mock.calls[0]?.[1]).toMatchObject({ deadlineMs: 91, signal })
  expect(await w.observed()).toBe(receipt)
  expect(result).toEqual({ kind: "ok", receipt, stream: w.stream })
})

test("an uncertain send settles its own anchor and closes the stream without retry", async () => {
  const w = watch(),
    failure = remoteFailure("unconfirmed", "not confirmed", "Read the receipt.", { uncertain: true }),
    send = mock(async () => failure)
  expect(await surfaceFor({ send, follow: w.follow }).sendWithReply(thread, args, {})).toBe(failure)
  expect(await w.observed()).toBe(failure)
  expect(w.stream.stop).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
})

test("a signal cancelled before admission opens no watch and issues no send", async () => {
  const w = watch(),
    send = mock(async () => ({ kind: "ok" as const, value: receipt }))
  expect(
    await surfaceFor({ send, follow: w.follow }).sendWithReply(thread, args, { signal: AbortSignal.abort() }),
  ).toMatchObject({
    kind: "error",
    code: "cancelled",
  })
  expect(w.follow).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})
