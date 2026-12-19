import { afterEach, describe, expect, mock, test } from "bun:test"

import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly"
import type { OmoPrincipal } from "../../omo-senpi/src/components/omo-sdk/contract"
import { createThreadSdk } from "../../omo-senpi/src/components/thread/sdk"
import { createRemoteThreadFixture } from "../../omo-senpi/src/components/thread/thread-remote-fixture"
import { runThreadCommand } from "../bin/lib/thread.js"

// #15021 (security owner's ruling): one key sent to one thread delivers once whatever the surface, within one principal
// class; connector and service keep books of their own; a conflict carries no text from either message.

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

type Surface = "tool" | "sdk" | "cli"
const SURFACES: readonly Surface[] = ["tool", "sdk", "cli"]
const LEGS = { here: "dur-local", b: "dur-on-b" } as const

function world(options?: Parameters<typeof account>[0]) {
  const a = account(options)
  const s = surface(a.remote)
  const sdk = s.sdk()
  const send = async (via: Surface, thread: string, text: string, key: string): Promise<Record<string, unknown>> => {
    if (via === "tool") return (await s.run("thread_send", { thread, message: text, idempotency_key: key })) as never
    if (via === "sdk") return (await sdk.send({ thread, text, idempotency_key: key })) as never
    const out: string[] = []
    await runThreadCommand(["send", thread, text, "--idempotency-key", key, "--json"], {
      engine: { run: () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      pluginRoot: "/plugin",
      agentDir: s.agentDir,
      env: {},
      cwd: process.cwd(),
      stdout: { write: (line: string) => void out.push(line) },
      stderr: { write: () => {} },
      platform: "linux",
      loadSqlite: async () => ({}),
      importSdk: async () => ({ createThreadSdk: () => ({ ...sdk, dispose: async () => {} }) }),
      identity: { uid: 501, user: "qa" },
    })
    return JSON.parse(out.join("")) as Record<string, unknown>
  }
  const onB = () => a.sent.filter((entry) => ["prompt", "admit_external_message"].includes(String(entry.rpc?.["type"])))
  const root = (principal: OmoPrincipal) =>
    assembleOmoSdk(
      {
        agentDir: s.agentDir,
        cwd: process.cwd(),
        principal,
        ports: { host: s.host, store: s.store, remote: a.remote },
      },
      {},
    )
  return { send, onB, root, peer: a, client: s }
}

describe("cross-surface same-class dedup: one key, one thread, one delivery across surfaces of one class", () => {
  for (const first of SURFACES)
    for (const second of SURFACES.filter((via) => via !== first))
      test(`#given ${first} sent under a key to the thread here #when ${second} repeats it #then the repeat answers the first delivery's identifiers, deduplicated`, async () => {
        const { send } = world()
        const one = await send(first, LEGS.here, "same message", "k-pair")
        const two = await send(second, LEGS.here, "same message", "k-pair")
        expect(one).toMatchObject({ kind: "ok", deduplicated: false })
        expect(two).toMatchObject({ kind: "ok", deduplicated: true })
        expect(two["delivery_id"]).toBe(one["delivery_id"])
        expect(JSON.stringify(two)).not.toContain("undefined")
      })
})

describe("one key, one thread on b: two senders, until the derived holder id (T1a)", () => {
  for (const first of SURFACES)
    for (const second of SURFACES.filter((via) => via !== first)) {
      const oneSender = first !== "tool" && second !== "tool"
      test(`#given ${first} sent under a key to the thread on b #when ${second} repeats it #then ${oneSender ? "one sender: b is handed it once" : "two senders: b is handed it twice"}`, async () => {
        const { send, onB } = world()
        const one = await send(first, LEGS.b, "same message", "k-pair")
        const two = await send(second, LEGS.b, "same message", "k-pair")
        expect(one).toMatchObject({ kind: "ok", deduplicated: false })
        expect(two).toMatchObject({ kind: "ok" })
        expect(onB()).toHaveLength(oneSender ? 1 : 2)
        expect(JSON.stringify(two)).not.toContain("undefined")
      })
    }
})

describe("conflict with no text from either side: a conflict carries no text from either message", () => {
  test("#given a key used for one message #when another message reuses it on another surface #then idempotency_conflict naming neither message", async () => {
    const { send } = world()
    await send("tool", "dur-local", "first cnry-1d7a", "k-conflict")
    const conflict = await send("sdk", "dur-local", "second cnry-9e2b", "k-conflict")
    expect(conflict).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } })
    expect(JSON.stringify(conflict)).not.toMatch(/cnry-/)
  })
})

describe("cross-class isolation: connector and service never share a person's book", () => {
  for (const kind of ["connector", "service"] as const)
    test(`#given a person sent under a key #when a ${kind} repeats the key #then it gets its own answer, never the person's replay, and the person's next repeat is still a repeat`, async () => {
      const { root } = world()
      const person = root({ kind: "person", uid: 501 })
      const first = (await person.threads.send({
        thread: "dur-local",
        message: "hello",
        idempotency_key: "k-class",
      })) as Record<string, unknown>
      const other = root(kind === "connector" ? { kind, binding: "b-1" } : { kind })
      const theirs = (await other.threads.send({
        thread: "dur-local",
        message: "hello",
        idempotency_key: "k-class",
      })) as Record<string, unknown>
      expect(theirs["delivery_id"]).not.toBe(first["delivery_id"])
      expect(theirs).not.toMatchObject({ deduplicated: true })
      expect(
        await person.threads.send({ thread: "dur-local", message: "hello", idempotency_key: "k-class" }),
      ).toMatchObject({
        kind: "ok",
        deduplicated: true,
        delivery_id: first["delivery_id"],
      })
    })
})

describe("a saved successful send to another device (#17146)", () => {
  const started = { disposition: "started", turnId: "1" }
  const cases = [
    { name: "no ID", promptResponse: started, id: undefined },
    { name: "a malformed ID", promptResponse: { ...started, clientMessageId: "invalid id" }, id: undefined },
    { name: "an engine ID", promptResponse: { ...started, clientMessageId: "cm-started" }, id: "cm-started" },
    {
      name: "a held admission",
      promptResponse: { disposition: "queued", admission: { clientMessageId: "cm-held" } },
      id: "cm-held",
      liveState: { paused: true },
    },
  ]
  for (const first of ["cli", "sdk"] as const)
    for (const { name, id, ...options } of cases)
      test(`#given ${first} received ${name} #when replayed offline and after reopen #then one prompt and every replay marked`, async () => {
        const { send, onB, peer, client } = world(options)
        const request = { thread: LEGS.b, text: "hello", idempotency_key: "remote-key" }
        const original = await send(first, request.thread, request.text, request.idempotency_key)
        expect(original).toMatchObject({ kind: "ok", deduplicated: false, device: "b" })
        if (id === undefined) expect(original).not.toHaveProperty("delivery_id")
        else expect(original["delivery_id"]).toBe(id)
        peer.setOnline("b", false)
        const offline = await send(
          first === "cli" ? "sdk" : "cli",
          request.thread,
          request.text,
          request.idempotency_key,
        )
        await client.store.dispose()
        peer.setOnline("b", true)
        const receipt = mock(async () => ({ kind: "unavailable" as const }))
        const reopened = createThreadSdk({
          agentDir: client.agentDir,
          cwd: process.cwd(),
          uid: 501,
          user: "tester",
          host: client.host,
          remote: { ...peer.remote, sessions: { ...peer.remote.sessions, receipt } },
        })
        try {
          const retries = await Promise.all([reopened.send(request), reopened.send(request)])
          expect(await reopened.send({ ...request, text: "changed" })).toMatchObject({
            kind: "error",
            error: { code: "idempotency_conflict" },
          })
          expect(onB()).toHaveLength(1)
          if (id === undefined) expect(receipt).not.toHaveBeenCalled()
          else expect(receipt).toHaveBeenCalledWith("b", request.thread, id)
          for (const retry of [offline, ...retries])
            expect(retry).toEqual({ ...original, deduplicated: true, outcome: { kind: "outcome_unavailable" } })
        } finally {
          await reopened.dispose()
        }
      })

  test("#given a session delivery #when retried across a disconnect #then one admission and the same ID", async () => {
    const { send, peer, onB } = world()
    const deliver = () => send("tool", LEGS.b, "hello", "session-key")
    const original = await deliver()
    expect(original).toMatchObject({ kind: "ok", deduplicated: false })
    expect(typeof original["delivery_id"]).toBe("string")
    peer.setOnline("b", false)
    const offline = await deliver()
    peer.setOnline("b", true)
    const online = await Promise.all([deliver(), deliver()])
    for (const retry of [offline, ...online])
      expect(retry).toMatchObject({
        kind: "ok",
        delivery_id: original["delivery_id"],
        deduplicated: true,
        outcome: { kind: "outcome_unavailable" },
      })
    expect(onB()).toHaveLength(1)
  })
})
