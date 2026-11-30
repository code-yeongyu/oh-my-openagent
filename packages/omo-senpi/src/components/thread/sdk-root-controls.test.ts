import { afterEach, describe, expect, test } from "bun:test"

import { assembleOmoSdk } from "../omo-sdk/assembly"
import { createRemoteThreadFixture } from "./thread-remote-fixture"

// #14951: threads.setReasoning and threads.archive on the root run the thread tools' own bodies (omo#14943 D2), keyed
// through the one receipt book: the root answers what thread_set_reasoning and thread_archive answer, on both legs.

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

function world() {
  const a = account()
  const s = surface(a.remote)
  const root = assembleOmoSdk(
    {
      agentDir: s.agentDir,
      cwd: process.cwd(),
      uid: 501,
      user: "qa",
      ports: { host: s.host, store: s.store, remote: a.remote },
    },
    {},
  )
  return { a, s, root }
}

const timeless = (answer: unknown) => ({ ...(answer as object), created_at: "<time>", updated_at: "<time>" })

describe("threads.setReasoning and threads.archive: the tools' bodies on the root (#14951)", () => {
  test.each(["dur-local", "dur-on-b"])(
    "#given thread %s #when the root sets its reasoning #then the same answer as thread_set_reasoning",
    async (thread) => {
      const viaRoot = await world().root.threads.setReasoning({ thread, level: "high" })
      const viaTool = await world().s.run("thread_set_reasoning", { thread, level: "high" })
      expect(viaRoot as unknown).toEqual(viaTool)
      expect(viaRoot).toMatchObject({ kind: "ok" })
    },
  )

  test.each(["dur-local", "dur-on-b"])(
    "#given thread %s #when the root archives it #then the same answer as thread_archive, and archived: false restores it",
    async (thread) => {
      const { root } = world()
      const viaRoot = await root.threads.archive({ thread })
      const viaTool = await world().s.run("thread_archive", { thread })
      expect(timeless(viaRoot)).toEqual(timeless(viaTool))
      expect(await root.threads.archive({ thread, archived: false })).toMatchObject({ kind: "ok", archived: false })
    },
  )

  test("#given a keyed archive #when it is repeated under the key #then the first answer and one effect", async () => {
    const { root, s } = world()
    const first = await root.threads.archive({ thread: "dur-local", idempotency_key: "k-arch" })
    const again = await root.threads.archive({ thread: "dur-local", idempotency_key: "k-arch" })
    expect(again).toEqual(first)
    expect(s.archived).toHaveLength(1)
  })

  test("#given a keyed reasoning change #when it is repeated under the key with another level #then idempotency_conflict and no second change", async () => {
    const { root } = world()
    expect(await root.threads.setReasoning({ thread: "dur-local", level: "high", idempotency_key: "k-r" })).toMatchObject(
      { kind: "ok" },
    )
    expect(
      await root.threads.setReasoning({ thread: "dur-local", level: "low", idempotency_key: "k-r" }),
    ).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } })
  })
})
