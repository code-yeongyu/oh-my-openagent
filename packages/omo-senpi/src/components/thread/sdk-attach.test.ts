import { afterEach, describe, expect, test } from "bun:test"

import { assembleOmoSdk } from "../omo-sdk/assembly"
import type { AttachEvent, AttachHandle, R, RemoteStream, ThreadHandle } from "../remote/types"
import { B_ROW, createRemoteThreadFixture } from "./thread-remote-fixture"

// #15974: threads.attach on the omo SDK root is the remote module's attach on the thread the one resolution names: its
// snapshot, events, reads, pending requests, answers, commands and served endpoint, ended by detach. Only a person or a
// script reaches it (security design 4.1): no session answers another session's dialog through it.

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

type Calls = { attaches: string[]; answered: unknown[]; detached: number }

function handle(calls: Calls, serve: "served" | "refused"): AttachHandle {
  const events: RemoteStream<AttachEvent> = {
    stop: () => undefined,
    async *[Symbol.asyncIterator]() {
      yield { kind: "record", record: { type: "agent_start" } }
    },
  }
  return {
    snapshot: { state: { isStreaming: false }, entries: [] } as unknown as AttachHandle["snapshot"],
    events,
    command: async () => ({ kind: "ok", value: { kind: "ok", response: { type: "response" } } }) as never,
    read: async () => ({ kind: "ok", value: { entries: [], next_before: null } }),
    serveEndpoint: async () =>
      serve === "served"
        ? { kind: "ok", value: { socketPath: "/tmp/attach.sock", sessionRef: "s-1" } }
        : ({
            kind: "error",
            code: "unsupported",
            message: "This client serves no endpoint.",
            next_action: "Attach from omo remote attach.",
            details: { feature: "serve_endpoint" },
          } as never),
    pending: () => [{ request_id: "q-1", kind: "confirm", title: "Run it?" }],
    answer: async (id, response) => {
      calls.answered.push({ id, response })
      return { kind: "ok", value: { answered: true } }
    },
    detach: async () => {
      calls.detached += 1
    },
  }
}

function world(
  options: { readonly serve?: "served" | "refused"; readonly principal?: { kind: "session"; session_id: string } } = {},
) {
  const a = account({ rows: [B_ROW] })
  const s = surface(a.remote)
  const calls: Calls = { attaches: [], answered: [], detached: 0 }
  const attach = async (thread: ThreadHandle): R<AttachHandle> => {
    calls.attaches.push(thread)
    return { kind: "ok", value: handle(calls, options.serve ?? "served") }
  }
  const remote = { ...a.remote, client: { ...a.remote.client, attach } }
  const root = assembleOmoSdk(
    {
      agentDir: s.agentDir,
      cwd: process.cwd(),
      uid: 501,
      user: "qa",
      ...(options.principal === undefined ? {} : { principal: options.principal }),
      ports: { host: s.host, store: s.store, remote },
    },
    {},
  )
  return { root, calls }
}

describe("threads.attach on the root (#15974)", () => {
  test("#given a session on another device #then the attach answers its snapshot, pending requests and answers, and detach ends it", async () => {
    const { root, calls } = world()
    const attached = await root.threads.attach({ thread: "dur-on-b" })
    if (attached.kind !== "ok") throw new Error(`attach: ${JSON.stringify(attached)}`)
    expect(calls.attaches).toEqual(["b/rk-on-b"])
    expect(attached.attach.snapshot).toMatchObject({ entries: [] })
    expect(await attached.attach.pending()).toEqual({ kind: "ok", value: [{ id: "q-1", kind: "confirm" }] })
    expect(await attached.attach.answer("q-1", { confirmed: true })).toEqual({ kind: "ok", value: { answered: true } })
    expect(calls.answered).toEqual([{ id: "q-1", response: { confirmed: true } }])
    expect(await attached.attach.serveEndpoint()).toEqual({
      kind: "ok",
      value: { socket: "/tmp/attach.sock", session: "s-1" },
    })
    await attached.attach.detach()
    expect(calls.detached).toBe(1)
  })

  test("#given a client that serves no endpoint #then serveEndpoint answers the module's refusal", async () => {
    const { root } = world({ serve: "refused" })
    const attached = await root.threads.attach({ thread: "dur-on-b" })
    if (attached.kind !== "ok") throw new Error("attach")
    expect(await attached.attach.serveEndpoint()).toMatchObject({ kind: "error", error: { code: "unsupported" } })
  })

  test("#given a session on this device #then local_only and nothing is attached", async () => {
    const { root, calls } = world()
    expect(await root.threads.attach({ thread: "dur-local" })).toMatchObject({
      kind: "error",
      error: { code: "local_only" },
    })
    expect(calls.attaches).toEqual([])
  })

  test("#given a session root #then the attach is refused before anything is attached", async () => {
    const { root, calls } = world({ principal: { kind: "session", session_id: "session-1" } })
    expect(await root.threads.attach({ thread: "dur-on-b" })).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed" },
    })
    expect(calls.attaches).toEqual([])
  })

  test("#given a signal that has already aborted #then cancelled and nothing is attached", async () => {
    const { root, calls } = world()
    const controller = new AbortController()
    controller.abort()
    expect(await root.threads.attach({ thread: "dur-on-b" }, { signal: controller.signal })).toMatchObject({
      kind: "error",
      error: { code: "cancelled" },
    })
    expect(calls.attaches).toEqual([])
  })
})
