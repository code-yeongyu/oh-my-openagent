import { afterEach, describe, expect, test } from "bun:test"

import { assembleOmoSdk } from "../omo-sdk/assembly"
import { createRemoteThreadFixture } from "./thread-remote-fixture"

// #15974: threads.handoff is thread_handoff's body on the omo SDK root, as the operator: the same resolve, delivery and
// answer, with exact matching only (security design 4.1, fuzzy target: a session's alone).

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

// A script's message to another device is the person's own prompt there (security design 4.1); a session's is admitted.
const SENDS = new Set(["prompt", "admit_external_message"])
type SentRecord = { readonly rpc?: Readonly<Record<string, unknown>> }
const sends = (sent: readonly SentRecord[]) => sent.filter((entry) => SENDS.has(String(entry.rpc?.["type"])))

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
  return { root, a, s }
}

// The answer a delivery carries that differs between two calls by design: its delivery id and when the row was seen.
const stable = (answer: unknown) => {
  const { delivery_id: _id, updated_at: _seen, ...rest } = answer as Record<string, unknown>
  return rest
}

describe("threads.handoff on the root (#15974)", () => {
  test("#given a thread on another device #when the root hands off to it #then it is delivered once, with the tool's answer", async () => {
    const tool = world()
    const root = world()
    const told = await tool.s.run("thread_handoff", { thread: "dur-on-b", message: "take over" })
    const handed = await root.root.threads.handoff({ thread: "dur-on-b", message: "take over" })
    expect(handed).toMatchObject({ kind: "ok", resolved_by: "exact_name", delivery: { kind: "started" } })
    expect(stable(handed)).toEqual(stable(told))
    expect(sends(root.a.sent)).toHaveLength(1)
  })

  test("#given a thread on this device #when the root hands off to it #then the gateway takes one delivery for it", async () => {
    const { root, s } = world()
    expect(await root.threads.handoff({ thread: "dur-local", message: "take over" })).toMatchObject({
      kind: "ok",
      thread: "dur-local",
      resolved_by: "exact_name",
    })
    expect(await s.store.list({ target_durable_id: "dur-local" })).toHaveLength(1)
  })

  test("#given a near-miss name #when a session hands off with match fuzzy it finds the thread, the root's script gets not_found", async () => {
    const tool = world()
    const root = world()
    expect(
      await tool.s.run("thread_handoff", { thread: "Local Pee", message: "take over", match: "fuzzy" }),
    ).toMatchObject({ kind: "ok", thread: "dur-local", resolved_by: "fuzzy" })
    expect(
      await root.root.threads.handoff({ thread: "Local Pee", message: "take over", match: "fuzzy" }),
    ).toMatchObject({ kind: "error", error: { code: "not_found" } })
    expect(await root.s.store.list({ target_durable_id: "dur-local" })).toHaveLength(0)
  })

  test("#given a key the caller named #when the handoff repeats under it #then the send book answers it, reporting the delivery's outcome now, and nothing is sent twice", async () => {
    const { root, a } = world()
    const input = { thread: "dur-on-b", message: "take over", idempotency_key: "k-handoff" }
    await root.threads.handoff(input)
    expect(await root.threads.handoff(input)).toMatchObject({ kind: "ok", thread: "dur-on-b" })
    expect(sends(a.sent)).toHaveLength(1)
  })

  test("#given a signal that has already aborted #then cancelled and nothing is sent", async () => {
    const { root, a } = world()
    const controller = new AbortController()
    controller.abort()
    expect(
      await root.threads.handoff({ thread: "dur-on-b", message: "take over" }, { signal: controller.signal }),
    ).toMatchObject({ kind: "error", error: { code: "cancelled" } })
    expect(sends(a.sent)).toHaveLength(0)
  })
})
