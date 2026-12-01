import { afterEach, describe, expect, spyOn, test } from "bun:test"

import { testOmoSdk } from "../omo-sdk/sdk-root.test-support"
import { THREAD_READ_DEFAULT_BYTES, THREAD_READ_MAX_BYTES } from "./contracts"
import type { ThreadTranscriptEntry } from "./reader"
import { ENGINE, createRemoteThreadFixture } from "./thread-remote-fixture"

// #14951 (slice T1b, B4): the root's thread reads, each the thread core's one body the tool runs, on this device
// (dur-local) and on device b (dur-on-b): threads.receipt, threads.readAfterWait, threads.messages, the list filters and
// the read's limit and idempotency key.

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

// 200 messages of about 1 KiB: about 200 KiB, more than the 128 KiB default budget.
const BIG: readonly ThreadTranscriptEntry[] = Array.from({ length: 200 }, (_, index) => ({
  role: index % 2 === 0 ? "user" : "assistant",
  content: `message ${index} ${"x".repeat(1000)}`,
}))

function rootOn(engine = ENGINE) {
  const a = account({ engine })
  const s = surface(a.remote, { engine })
  const root = testOmoSdk({
    agentDir: s.agentDir,
    cwd: process.cwd(),
    uid: 501,
    user: "qa",
    ports: { host: s.host, store: s.store, remote: a.remote },
  })
  return { a, s, root }
}

const bytes = (entries: readonly unknown[]): number =>
  entries.reduce<number>((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry), "utf8"), 0)

describe("threads.receipt", () => {
  test("#given the root sent to a thread on this device #when it asks for that delivery's receipt #then it answers the delivery's outcome, as thread_read's receipt branch does for its caller", async () => {
    const { root } = rootOn()
    const sent = (await root.threads.send({ thread: "dur-local", message: "receipt me" })) as { delivery_id?: string }
    expect(sent.delivery_id).toBeString()
    expect(await root.threads.receipt({ thread: "dur-local", delivery_id: String(sent.delivery_id) })).toMatchObject({
      kind: "ok",
      thread: "dur-local",
      delivery_id: sent.delivery_id,
      outcome: { kind: "pending" },
    })
  })

  test("#given a delivery id the root never sent #when it asks for its receipt #then outcome_unavailable, and nothing is sent", async () => {
    const { root, a } = rootOn()
    const before = a.sent.length
    expect(await root.threads.receipt({ thread: "dur-local", delivery_id: "dlv-nobody" })).toMatchObject({
      kind: "ok",
      outcome: { kind: "outcome_unavailable" },
    })
    expect(a.sent.length).toBe(before)
  })
})

describe("threads.readAfterWait", () => {
  test.each(["dur-local", "dur-on-b"])(
    "#given an idle thread %s #when the root reads after a wait #then it answers the transcript with the wait block, as thread_read's wait branch does",
    async (thread) => {
      const { root, s } = rootOn()
      const unmeasured = (answer: unknown) => {
        const { wait, ...rest } = answer as { readonly wait?: Record<string, unknown> }
        return { ...rest, wait: wait === undefined ? undefined : { ...wait, waited_ms: 0 } }
      }
      const viaRoot = unmeasured(await root.threads.readAfterWait({ thread, wait_ms: 1 }))
      const viaTool = unmeasured(await s.run("thread_read", { thread, wait_ms: 1 }))
      expect(viaRoot.wait).toBeDefined()
      expect(viaRoot).toEqual(viaTool)
    },
  )
})

describe("threads.messages", () => {
  test.each(["dur-local", "dur-on-b"])(
    "#given a live thread %s whose messages fit the default budget #when the root asks for its messages #then every one, not truncated, at the default budget",
    async (thread) => {
      const { root } = rootOn()
      expect(await root.threads.messages({ thread })).toMatchObject({
        kind: "ok",
        messages: ENGINE.messages,
        truncated: false,
        total_items: ENGINE.messages.length,
        max_bytes: THREAD_READ_DEFAULT_BYTES,
      })
    },
  )

  test.each(["dur-local", "dur-on-b"])(
    "#given %s holding more than the default budget #when the root asks for its messages #then the newest that fit 128 KiB, truncated, with the whole count",
    async (thread) => {
      const { root } = rootOn({ ...ENGINE, messages: [...BIG] })
      const answer = (await root.threads.messages({ thread })) as unknown as {
        readonly messages: readonly ThreadTranscriptEntry[]
      }
      expect(answer).toMatchObject({ kind: "ok", truncated: true, total_items: BIG.length })
      expect(bytes(answer.messages)).toBeLessThanOrEqual(THREAD_READ_DEFAULT_BYTES)
      expect(answer.messages).toEqual(BIG.slice(BIG.length - answer.messages.length))
    },
  )

  test("#given a smaller budget of the caller's #when the root asks for the messages #then at most that budget, newest kept, not clamped", async () => {
    const { root } = rootOn({ ...ENGINE, messages: [...BIG] })
    const answer = (await root.threads.messages({ thread: "dur-local", max_bytes: 4096 })) as unknown as {
      readonly messages: readonly ThreadTranscriptEntry[]
    }
    expect(answer).toMatchObject({ kind: "ok", truncated: true, total_items: BIG.length, max_bytes: 4096 })
    expect(bytes(answer.messages)).toBeLessThanOrEqual(4096)
    expect(answer.messages.at(-1)).toEqual(BIG.at(-1))
    expect("clamped" in answer).toBe(false)
  })

  test("#given a budget over the 1 MiB cap #when the root asks for the messages #then the read takes the cap and says it was clamped, never refused", async () => {
    const { root, s } = rootOn({ ...ENGINE, messages: [...BIG] })
    const asked = spyOn(s.host, "getMessages")
    expect(await root.threads.messages({ thread: "dur-local", max_bytes: THREAD_READ_MAX_BYTES * 2 })).toMatchObject({
      kind: "ok",
      max_bytes: THREAD_READ_MAX_BYTES,
      clamped: true,
      truncated: false,
    })
    expect(asked).toHaveBeenCalled()
  })

  test("#given an address nothing holds #when the root asks for its messages #then not_found, as every control answers it", async () => {
    const { root } = rootOn()
    expect(await root.threads.messages({ thread: "nobody-here" })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
  })
})

describe("threads.list filters", () => {
  const threads = (answer: unknown) =>
    ((answer as { threads?: readonly { thread: string }[] }).threads ?? []).map((row) => row.thread)

  test("#given threads here and on device b #when the root lists by device, name and project #then only the matching rows", async () => {
    const { root } = rootOn()
    expect(threads(await root.threads.list({ all_scope: true, device: "b" }))).toEqual(["dur-on-b"])
    expect(threads(await root.threads.list({ all_scope: true, device: "here" }))).toEqual(["dur-local"])
    expect(threads(await root.threads.list({ all_scope: true, name: "ON B" }))).toEqual(["dur-on-b"])
    expect(threads(await root.threads.list({ all_scope: true, project: "/work/b" }))).toEqual(["dur-on-b"])
  })

  test("#given archived false #when the root lists #then no archived row; archived true lists archived rows only", async () => {
    const { root } = rootOn()
    const unarchived = (await root.threads.list({ all_scope: true, archived: false })) as {
      readonly kind: string
      readonly threads: readonly { readonly state?: string }[]
    }
    expect(unarchived.kind).toBe("ok")
    expect(unarchived.threads.length).toBeGreaterThan(0)
    expect(unarchived.threads.every((row) => row.state !== "archived")).toBe(true)
    const archived = (await root.threads.list({ all_scope: true, archived: true })) as {
      readonly kind: string
      readonly threads: readonly { readonly state?: string }[]
    }
    expect(archived.kind).toBe("ok")
    expect(archived.threads.every((row) => row.state === "archived")).toBe(true)
  })

  test("#given a workspace other than the caller's #when the root lists without all_scope #then the caller's thread is not listed", async () => {
    const { root } = rootOn()
    expect(threads(await root.threads.list({}))).toContain("dur-local")
    expect(threads(await root.threads.list({ workspace: "/nowhere/else" }))).not.toContain("dur-local")
  })

  // #15073's query/limit narrow the rows the scope filters already chose; they never widen past them.
  test("#given a query naming the caller's thread from another workspace without all_scope #when the root lists #then the thread stays out", async () => {
    const { root } = rootOn()
    expect(threads(await root.threads.list({ query: "dur-local" }))).toEqual(["dur-local"])
    expect(threads(await root.threads.list({ workspace: "/nowhere/else", query: "dur-local" }))).toEqual([])
    const scoped = threads(await root.threads.list({ workspace: "/nowhere/else" }))
    const queried = threads(await root.threads.list({ workspace: "/nowhere/else", query: "dur" }))
    expect(queried.every((thread) => scoped.includes(thread))).toBe(true)
  })

  test("#given all_scope #when the root lists with a query #then only rows the scope already lists remain", async () => {
    const { root } = rootOn()
    const all = threads(await root.threads.list({ all_scope: true }))
    const narrowed = threads(await root.threads.list({ all_scope: true, query: "dur" }))
    expect(narrowed.every((thread) => all.includes(thread))).toBe(true)
    expect(threads(await root.threads.list({ all_scope: true, device: "here", query: "dur-on-b" }))).toEqual([])
  })

  test("#given a list under a key #when the key is reused with another filter #then idempotency_conflict", async () => {
    const { root } = rootOn()
    expect(await root.threads.list({ all_scope: true, idempotency_key: "k-list" })).toMatchObject({ kind: "ok" })
    expect(await root.threads.list({ all_scope: true, device: "b", idempotency_key: "k-list" })).toMatchObject({
      kind: "error",
      error: { code: "idempotency_conflict" },
    })
  })
})

describe("threads.read inputs", () => {
  test("#given a thread with several transcript items #when the root reads with limit 1 #then the one newest item of the unlimited read", async () => {
    const { root } = rootOn()
    const all = (await root.threads.read({ thread: "dur-local" })) as { readonly items: readonly unknown[] }
    const one = (await root.threads.read({ thread: "dur-local", limit: 1 })) as {
      readonly items: readonly { readonly seq: number }[]
    }
    expect(all.items.length).toBeGreaterThan(1)
    // readThread windows a live read to `limit` and numbers that slice from 1 (#16086), so the message is compared.
    const message = ({ seq: _seq, ...rest }: { readonly seq: number }) => rest
    expect(one.items.map(message)).toEqual(all.items.slice(-1).map((item) => message(item as { readonly seq: number })))
  })

  test("#given a read under a key #when it is repeated, then reused for another thread #then the first answer, then idempotency_conflict", async () => {
    const { root } = rootOn()
    const first = await root.threads.read({ thread: "dur-local", idempotency_key: "k-read" })
    expect(first).toMatchObject({ kind: "ok" })
    expect(await root.threads.read({ thread: "dur-local", idempotency_key: "k-read" })).toEqual(first)
    expect(await root.threads.read({ thread: "dur-on-b", idempotency_key: "k-read" })).toMatchObject({
      kind: "error",
      error: { code: "idempotency_conflict" },
    })
  })
})
