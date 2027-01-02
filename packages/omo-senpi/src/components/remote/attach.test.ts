import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { createConnection } from "node:net"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { PEER, SESSION_ID } from "../../../../device-service-core/test/local-api/conformance/world.ts"
import { pushDetached, pushFrame, pushRecords, pushSnapshot, reader, THREAD, worldWith } from "./attach.test-support"
import { shortTempDir } from "../../../test-support/short-tmp"
import { pipeAddress, serveRemoteAttach } from "../../../../omo-native/remote-attach"
import type { RemoteClientDeps } from "./client"
import { attachMember } from "./attach-open"
import { nextActionFor, remoteFailure } from "./codes"
import { DEADLINES } from "./deadlines"
import { canonicalizeThreadHandle, handleOf } from "./seams"
import { clientOn, closeClients, failureOf, fakeClock, startModeOwner, startOwner } from "./testing/fake-service"
import type { AttachHandle, JsonObject } from "./types"

// Rows of `attach` (#13414 U2): the live attach's snapshot, events, pending UI requests (#12750) and answers, over the
// device service's conformance owner and a fake clock.

afterEach(closeClients)

const SELECT = {
  type: "extension_ui_request",
  id: "ui-1",
  method: "select",
  title: "Allow bash?",
  options: ["Yes", "No"],
}
const SECRET = { type: "extension_ui_request", id: "ui-2", method: "input", title: "API key", secret: true }
const QUESTION = {
  type: "extension_ui_request",
  id: "q-1",
  method: "question",
  requestId: "q-1",
  toolCallId: "call-9",
  waitForAnswer: true,
  questions: [{ id: "a", header: "Pick", question: "Which branch?", options: [{ label: "main" }], multiSelect: false }],
  timeout: 60_000,
  askedAtMs: 1,
  deadlineAtMs: 60_001,
  remainingMs: 60_000,
}
const STATE: JsonObject = {
  sessionId: "engine-1",
  isStreaming: true,
  pendingDialogs: [SELECT, SECRET],
  pendingQuestions: [QUESTION],
}

const attached = async (
  state: JsonObject = STATE,
  records: readonly JsonObject[] = [],
  deps: Partial<RemoteClientDeps> = {},
) => {
  const owner = await startOwner(worldWith(state, records))
  const outcome = await clientOn(owner.stateDir, fakeClock(), undefined, deps).attach(THREAD)
  if (outcome.kind !== "ok") throw new Error(`expected an attach, got ${JSON.stringify(outcome)}`)
  return { owner, handle: outcome.value }
}

// The endpoint server a caller outside `omo remote`'s local-only graph injects (#13440): omo-native's own.
const SERVING: Partial<RemoteClientDeps> = { serveAttach: (attach, label) => serveRemoteAttach(attach, { label }) }

// Windows serves the endpoint on a named pipe derived from the path and secret. The `.sock` path is not a file.
const pipeIsOpen = (socketPath: string): Promise<boolean> => {
  const address = pipeAddress(socketPath, readFileSync(`${socketPath}.secret`))
  return new Promise((resolve) => {
    const socket = createConnection(address)
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => resolve(false))
  })
}

const ids = (handle: AttachHandle): string[] => handle.pending().map((request) => request.request_id)

describe("attach rows: open", () => {
  test("#given a live session with dialogs #when attach opens #then it answers the snapshot, the answerable pending requests and the records from then on", async () => {
    const { handle } = await attached(STATE, [{ type: "message_update", text: "hi" }])
    expect(handle.snapshot.state).toMatchObject({ sessionId: "engine-1" })
    expect(handle.pending()).toEqual([
      { request_id: "ui-1", kind: "select", title: "Allow bash?", options: ["Yes", "No"] },
      {
        request_id: "q-1",
        kind: "question",
        title: "Pick",
        message: "Which branch?",
        options: ["main"],
        tool_call_id: "call-9",
        deadline_at_ms: 60_001,
      },
    ])
    expect(await reader(handle.events).next("the first record")).toEqual({
      kind: "record",
      record: { type: "message_update", text: "hi" },
    })
    await handle.detach()
  })

  test("#given addresses that name no session #when attach opens #then a name is invalid_arguments and an unknown session not_found", async () => {
    const owner = await startOwner(worldWith(STATE))
    const client = clientOn(owner.stateDir, fakeClock())
    const name = canonicalizeThreadHandle("my-thread", {})
    if (name.kind !== "ok") throw new Error("a name parses")
    expect(failureOf(await client.attach(name.value.handle)).code).toBe("invalid_arguments")
    // A well-formed listing key the device does not hold: a service with #1350 refuses an id that is no key at all as
    // invalid_request before any lookup.
    expect(failureOf(await client.attach(handleOf(PEER, "bm90LWhlbGQta2V5LTAwMQ")))).toMatchObject({
      code: "not_found",
      details: { kind: "session" },
    })
  })

  test("#given a session on a device #when attach names the device by its name in any case #then it attaches to that session; a device no form names is not_found{device}", async () => {
    const owner = await startOwner(worldWith(STATE))
    const client = clientOn(owner.stateDir, fakeClock())
    for (const device of ["Studio", "studio"]) {
      const opened = await client.attach(handleOf(device, SESSION_ID))
      if (opened.kind !== "ok") throw new Error(`expected an attach by ${device}, got ${JSON.stringify(opened)}`)
      expect(opened.value.snapshot.state).toMatchObject({ sessionId: "engine-1" })
      await opened.value.detach()
    }
    expect(failureOf(await client.attach(handleOf("Nowhere", SESSION_ID)))).toMatchObject({
      code: "not_found",
      details: { kind: "device", device: "Nowhere" },
    })
  })

  test("#given a session part that is no id shape and no listed key #when attach opens on a device whose locate would answer it #then not_found{session} and the device is never attached", async () => {
    const owner = await startOwner({ ...worldWith(STATE), located: { [PEER]: { "my-thread": SESSION_ID } } })
    const client = clientOn(owner.stateDir, fakeClock())
    expect(failureOf(await client.attach(handleOf(PEER, "my-thread")))).toMatchObject({
      code: "not_found",
      details: { kind: "session" },
    })
    expect(owner.state.attaches.size).toBe(0)
  })

  test("#given an online device that missed the listing round #when attach names a session on it by a name #then device_unavailable listing_incomplete naming it, as the session members answer, never not_found", async () => {
    const world = worldWith(STATE)
    const owner = await startOwner({
      ...world,
      listing: { ...world.listing, revisions: [{ rows: [], incomplete: [PEER] }] },
    })
    const client = clientOn(owner.stateDir, fakeClock())
    expect(failureOf(await client.attach(handleOf(PEER, "my-thread")))).toMatchObject({
      code: "device_unavailable",
      details: { reason: "listing_incomplete", devices: [PEER] },
    })
    expect(owner.state.attaches.size).toBe(0)
  })

  test("#given a caller deadline #when attach reads the roster and then opens #then the open runs under what is left of that one deadline", async () => {
    const clock = fakeClock()
    const deadlines: (number | undefined)[] = []
    const unreached = () => Promise.reject(new Error("attach reads the roster and opens through member"))
    const studio = {
      id: PEER,
      name: "Studio",
      platform: "darwin",
      online: true,
      last_seen_ms: null,
      caps: { attach: true, machine: false, control: false },
    }
    const attach = attachMember({
      sender: { kind: "person", uid: "user-1" },
      closed: new AbortController().signal,
      timers: clock,
      deps: { version: "5.1.70" },
      dial: unreached,
      self: () => {
        throw new Error("unreached")
      },
      localSessions: unreached,
      sessionsList: unreached,
      devicesList: async () => {
        clock.advance(600)
        return { kind: "ok", value: [studio] }
      },
      member: async (opts) => {
        deadlines.push(opts?.deadlineMs)
        return remoteFailure("timeout", "stopped here", nextActionFor("timeout"))
      },
    })
    expect(failureOf(await attach(THREAD, { deadlineMs: 1_000 })).code).toBe("timeout")
    expect(deadlines).toEqual([400])
  })

  test("#given a mistyped session id and an unknown durable id #when attach opens #then each is not_found, never unsupported", async () => {
    // The device answers session.locate and holds no session by either id.
    const owner = await startOwner({ ...worldWith(STATE), located: { [PEER]: {} } })
    const client = clientOn(owner.stateDir, fakeClock())
    // The service refuses an id that is no listing key as invalid_request (#1350); the attach locates it once instead.
    for (const session of ["no such session", "0195f0c4-7a1b-7c2d-8e3f-4a5b6c7d8e9f"])
      expect(failureOf(await client.attach(handleOf(PEER, session)))).toMatchObject({
        code: "not_found",
        details: { kind: "session" },
      })
  })

  test("#given a host that never sends the snapshot #when attach waits #then it answers timeout at attachOpen", async () => {
    const clock = fakeClock()
    const { owner, withheld } = await startModeOwner("attach-stall", worldWith(STATE))
    const opening = clientOn(owner.stateDir, clock).attach(THREAD)
    await withheld("snapshot")
    clock.advance(DEADLINES.attachOpen)
    expect(failureOf(await opening)).toMatchObject({ code: "timeout", details: { deadline_ms: DEADLINES.attachOpen } })
  })

  test("#given an engine whose snapshot carries no pendingDialogs #when attach opens #then approvals_unobservable names the device", async () => {
    const { handle } = await attached({ sessionId: "engine-1", isStreaming: false })
    expect(await reader(handle.events).next("approvals_unobservable")).toEqual({
      kind: "approvals_unobservable",
      device: PEER,
    })
    await handle.detach()
  })
})

describe("attach rows: pending UI requests (#12750)", () => {
  test("#given a shown dialog #when a re-attach snapshot no longer holds it #then frame_settled cancelled, a new one is a frame, and pending is recomputed", async () => {
    const { owner, handle } = await attached()
    const events = reader(handle.events)
    const ui3 = { type: "extension_ui_request", id: "ui-3", method: "confirm", title: "Push?", message: "to main" }
    pushSnapshot(owner, {
      sessionId: "engine-1",
      isStreaming: true,
      pendingDialogs: [ui3, SECRET],
      pendingQuestions: [QUESTION],
    })
    expect(await events.next("the settled-away dialog")).toEqual({
      kind: "frame_settled",
      request_id: "ui-1",
      how: "cancelled",
    })
    expect(await events.next("the new dialog")).toEqual({
      kind: "frame",
      request: { request_id: "ui-3", kind: "confirm", title: "Push?", message: "to main" },
    })
    expect(ids(handle)).toEqual(["ui-3", "q-1"])
    expect(handle.snapshot.attach_id).toBe(2)
    await handle.detach()
  })

  test("#given the session's dialog mirror #when a dialog is raised and settled #then frame and frame_settled; a raiser-only one is never a frame or pending, only a record", async () => {
    const { owner, handle } = await attached({ sessionId: "engine-1", isStreaming: true, pendingDialogs: [] })
    const events = reader(handle.events)
    const ui5 = { type: "extension_ui_request", id: "ui-5", method: "input", title: "Name" }
    const secret = {
      type: "ui_request_pending",
      uiRequestId: "ui-4",
      method: "input",
      request: { ...SECRET, id: "ui-4" },
    }
    const secretSettled = { type: "ui_request_settled", uiRequestId: "ui-4", disposition: "answered" }
    pushRecords(owner, [
      secret,
      { type: "ui_request_pending", uiRequestId: "ui-5", method: "input", request: ui5 },
      { type: "ui_request_settled", uiRequestId: "ui-5", disposition: "answered" },
      secretSettled,
    ])
    // The session still waits on the raiser-only one, so its mirror goes on as a record for follow and wait.
    expect(await events.next("the raiser-only mirror record")).toEqual({ kind: "record", record: secret })
    expect(await events.next("the raised dialog")).toEqual({
      kind: "frame",
      request: { request_id: "ui-5", kind: "input", title: "Name" },
    })
    expect(await events.next("its settle")).toEqual({ kind: "frame_settled", request_id: "ui-5", how: "answered" })
    expect(await events.next("the raiser-only settle record")).toEqual({ kind: "record", record: secretSettled })
    expect(handle.pending()).toEqual([])
    await handle.detach()
  })

  test("#given a settle for a request this attach never showed #when it arrives #then no frame_settled, the record goes on as it is", async () => {
    const { owner, handle } = await attached({ sessionId: "engine-1", isStreaming: true, pendingDialogs: [] })
    const events = reader(handle.events)
    const settle = { type: "ui_request_settled", uiRequestId: "ui-77", disposition: "answered" }
    pushRecords(owner, [settle, { type: "agent_start" }])
    expect(await events.next("the settle record")).toEqual({ kind: "record", record: settle })
    expect(await events.next("the next record")).toEqual({ kind: "record", record: { type: "agent_start" } })
    await handle.detach()
  })

  test("#given a dialog raised on this connection's delegated channel #when it arrives #then it is a frame once, secret included, and pending holds it", async () => {
    const { owner, handle } = await attached({ sessionId: "engine-1", isStreaming: true, pendingDialogs: [] })
    const events = reader(handle.events)
    pushFrame(owner, { ...SECRET, id: "ui-6" })
    pushRecords(owner, [{ type: "agent_start" }])
    expect(await events.next("the delegated dialog")).toEqual({
      kind: "frame",
      request: { request_id: "ui-6", kind: "input", title: "API key", secret: true },
    })
    expect(await events.next("the next record")).toEqual({ kind: "record", record: { type: "agent_start" } })
    expect(ids(handle)).toEqual(["ui-6"])
    await handle.detach()
  })

  test("#given a sign-in's questions #when they arrive #then a choice carries its ids in the order of its labels and an input its placeholder; ids that repeat or do not match are left out", async () => {
    const { owner, handle } = await attached({ sessionId: "engine-1", isStreaming: false, pendingDialogs: [] })
    const events = reader(handle.events)
    const choice = { ...SELECT, title: "How to sign in?", options: ["Browser", "Copy a code"] }
    pushFrame(owner, { ...choice, id: "ui-7", optionIds: ["browser", "copy_code"] })
    pushFrame(owner, { ...choice, id: "ui-8", optionIds: ["browser"] })
    pushFrame(owner, { ...choice, id: "ui-10", optionIds: ["same", "same"] })
    pushFrame(owner, {
      type: "extension_ui_request",
      id: "ui-9",
      method: "input",
      title: "Code",
      placeholder: "http://localhost:1/cb",
    })
    const request = { kind: "select" as const, title: "How to sign in?", options: ["Browser", "Copy a code"] }
    expect(await events.next("the choice")).toEqual({
      kind: "frame",
      request: { ...request, request_id: "ui-7", option_ids: ["browser", "copy_code"] },
    })
    expect(await events.next("the choice with too few ids")).toEqual({
      kind: "frame",
      request: { ...request, request_id: "ui-8" },
    })
    expect(await events.next("the choice whose ids repeat")).toEqual({
      kind: "frame",
      request: { ...request, request_id: "ui-10" },
    })
    expect(await events.next("the input")).toEqual({
      kind: "frame",
      request: { request_id: "ui-9", kind: "input", title: "Code", placeholder: "http://localhost:1/cb" },
    })
    await handle.detach()
  })

  test("#given a secret dialog raised on this connection's own channel #when it is answered #then one frame_settled and pending is empty", async () => {
    const { owner, handle } = await attached({ sessionId: "engine-1", isStreaming: true, pendingDialogs: [] })
    const events = reader(handle.events)
    const mirror = {
      type: "ui_request_pending",
      uiRequestId: "ui-6",
      method: "input",
      request: { ...SECRET, id: "ui-6" },
    }
    pushFrame(owner, { ...SECRET, id: "ui-6" })
    pushRecords(owner, [mirror, { type: "ui_request_settled", uiRequestId: "ui-6", disposition: "answered" }])
    expect(await events.next("the raiser's frame")).toMatchObject({ kind: "frame", request: { request_id: "ui-6" } })
    expect(await events.next("the mirror record")).toEqual({ kind: "record", record: mirror })
    expect(await events.next("the settle")).toEqual({ kind: "frame_settled", request_id: "ui-6", how: "answered" })
    expect(handle.pending()).toEqual([])
    await handle.detach()
  })

  test("#given another device #when an attach sends engine records #then the relay receives them unchanged", async () => {
    const { owner, handle } = await attached()
    const records: JsonObject[] = [
      {
        type: "prompt",
        message: "hi",
        images: [{ type: "image", data: "AQ==", mimeType: "image/png" }],
        clientMessageId: "m1",
        streamingBehavior: "steer",
      },
      { type: "get_effect_status", clientMessageId: "m1" },
      { type: "get_state" },
      { type: "interrupt" },
    ]
    for (const record of records) expect((await handle.command(record)).kind).toBe("ok")
    expect(owner.state.commands).toEqual(records)
    await handle.detach()
  })

  test("#given a pending dialog #when answer runs #then extension_ui_response names it by id and uiRequestId", async () => {
    const { owner, handle } = await attached()
    expect(await handle.answer("ui-1", { value: "Yes" })).toEqual({ kind: "ok", value: { answered: true } })
    expect(owner.state.commands).toContainEqual({
      type: "extension_ui_response",
      id: "ui-1",
      uiRequestId: "ui-1",
      value: "Yes",
    })
    await handle.detach()
  })
})

/** The labels the pinned engine itself offers on the question whether to trust a project (its own `get_project_trust`). */
async function engineTrustLabels(): Promise<readonly string[]> {
  const manifestPath = createRequire(import.meta.url).resolve("@code-yeongyu/senpi/package.json")
  const { bin } = JSON.parse(readFileSync(manifestPath, "utf8")) as { readonly bin: Readonly<Record<string, string>> }
  const cli = resolve(dirname(manifestPath), Object.values(bin)[0] ?? "")
  const home = shortTempDir("trust-labels.")
  const env = {
    PATH: process.env["PATH"],
    HOME: home,
    USERPROFILE: home,
    SENPI_CODING_AGENT_DIR: join(home, "agent"),
    PI_OFFLINE: "1",
  }
  const engine = spawn(process.execPath, [cli, "--mode", "rpc"], { cwd: home, env, stdio: ["pipe", "pipe", "ignore"] })
  const exited = new Promise((done) => engine.once("close", done))
  try {
    engine.stdin.write(`${JSON.stringify({ id: "labels", type: "get_project_trust" })}\n`)
    for await (const line of createInterface({ input: engine.stdout })) {
      const answer = JSON.parse(line) as {
        readonly id?: string
        readonly data: { readonly choices: readonly { readonly label: string }[] }
      }
      if (answer.id === "labels") return answer.data.choices.map(({ label }) => label)
    }
    throw new Error("the engine ended without answering get_project_trust")
  } finally {
    engine.kill("SIGKILL")
    await exited
    rmSync(home, { recursive: true, force: true })
  }
}

// Asked once while the file loads: a whole engine start is no part of what the test below measures.
const ENGINE_TRUST_LABELS = await engineTrustLabels()

describe("attach rows: the person's trust decisions", () => {
  const TRUST = {
    type: "extension_ui_request",
    id: "ui-trust",
    method: "select",
    title: "Project trust",
    options: ["Trust", "Trust (this session only)", "Do not trust"],
  }

  test("#given an open trust question #when a caller answers it or sends a trust command #then it is refused and nothing reaches the device", async () => {
    const { owner, handle } = await attached({ ...STATE, pendingDialogs: [SELECT, TRUST] })
    const attempts = [
      await handle.answer("ui-trust", { value: "Trust" }),
      await handle.answer("ui-trust", { value: "Trust (this session only)" }),
      await handle.command({ type: "extension_ui_response", id: "ui-trust", uiRequestId: "ui-trust", value: "Trust" }),
      await handle.command({ type: "extension_ui_response", id: "ui-trust", value: "Trust" }),
      await handle.command({ type: "set_project_trust", choice: "trust" }),
      await handle.command({ type: "set_project_setting", key: "permissionPreset", value: "full-access" }),
    ]

    expect(attempts.map(failureOf).map(({ code }) => code)).toEqual(attempts.map(() => "sender_not_allowed"))
    expect(owner.state.commands).toEqual([])
    await handle.detach()
  })

  test("#given the trust question as the pinned engine words it #when a caller picks any of its choices #then each is refused", async () => {
    const options = ENGINE_TRUST_LABELS
    const { owner, handle } = await attached({ ...STATE, pendingDialogs: [{ ...TRUST, options }] })
    const picked = await Promise.all(options.map((value) => handle.answer("ui-trust", { value })))

    expect(options.length).toBeGreaterThan(1)
    expect(picked.map(failureOf).map(({ code }) => code)).toEqual(options.map(() => "sender_not_allowed"))
    expect(owner.state.commands).toEqual([])
    await handle.detach()
  })

  test("#given an answer that names no open question, or two different ones #when it is sent #then it is refused and nothing reaches the device", async () => {
    const { owner, handle } = await attached({ ...STATE, pendingDialogs: [SELECT, TRUST] })
    const attempts = [
      await handle.answer("ui-unknown", { value: "Trust" }),
      await handle.command({ type: "extension_ui_response", value: "Trust" }),
      await handle.command({ type: "extension_ui_response", id: "ui-trust", uiRequestId: "ui-1", value: "Trust" }),
      await handle.command({ type: "extension_ui_response", id: "ui-1", uiRequestId: "ui-trust", value: "Trust" }),
    ]

    expect(attempts.map(failureOf).map(({ code }) => code)).toEqual(attempts.map(() => "sender_not_allowed"))
    expect(owner.state.commands).toEqual([])
    await handle.detach()
  })

  test("#given an open trust question #when a caller cancels it, reads the trust or answers another question #then that still reaches the device", async () => {
    const { owner, handle } = await attached({ ...STATE, pendingDialogs: [SELECT, TRUST] })
    await handle.answer("ui-trust", { cancelled: true })
    await handle.command({ type: "get_project_trust" })
    await handle.answer("ui-1", { value: "Yes" })

    expect(owner.state.commands.map(({ type }) => type)).toEqual([
      "extension_ui_response",
      "get_project_trust",
      "extension_ui_response",
    ])
    await handle.detach()
  })
})

describe("attach rows: events buffer", () => {
  // The events kept for a reader that has not read yet: 1024. Past it the oldest go and the reader learns so first.
  const KEPT = 1024

  test("#given an attach nobody reads #when more events than it keeps arrive #then the first read is channel_lost events_overflow, then the newest", async () => {
    const { owner, handle } = await attached({ sessionId: "engine-1", isStreaming: true, pendingDialogs: [] })
    const sent = KEPT + 476
    for (let from = 0; from < sent; from += 100)
      pushRecords(
        owner,
        Array.from({ length: Math.min(100, sent - from) }, (_, i) => ({ type: "message_update", n: from + i })),
      )
    // A request on the same connection is answered after every record pushed before it.
    await handle.read({ tail: 1 })
    await handle.detach()
    const events = reader(handle.events)
    expect(await events.next("the overflow notice")).toEqual({ kind: "channel_lost", reason: "events_overflow" })
    const kept: unknown[] = []
    for (let event = await events.next("a kept record"); event !== "done"; event = await events.next("a kept record"))
      kept.push(event.kind === "record" ? event.record["n"] : event)
    expect(kept).toEqual(Array.from({ length: KEPT }, (_, i) => sent - KEPT + i))
  })
})

describe("attach rows: read", () => {
  test("#given an attach over the device service #when a read asks for a page the service refuses #then invalid_arguments, as the same read of a session on this device answers", async () => {
    const { handle } = await attached({ sessionId: "engine-1", isStreaming: false, pendingDialogs: [] })
    // The service refuses a page size outside 1-200 invalid_request; session.read carries nothing else of the caller's.
    for (const tail of [0, 201])
      expect(failureOf(await handle.read({ tail }))).toMatchObject({
        code: "invalid_arguments",
        next_action: nextActionFor("invalid_arguments"),
        details: { local_api_code: "invalid_request" },
      })
    await handle.detach()
  })
})

describe("attach rows: events reader", () => {
  test("#given an attach's events being read #when a second reader iterates them at the same time #then it fails at its start and the first keeps reading", async () => {
    const { owner, handle } = await attached({ sessionId: "engine-1", isStreaming: true, pendingDialogs: [] })
    const first = reader(handle.events)
    const second = handle.events[Symbol.asyncIterator]()
    const firstRead = first.next("the first reader's record")
    await expect(second.next()).rejects.toThrow("one reader")
    pushRecords(owner, [{ type: "agent_start" }])
    expect(await firstRead).toEqual({ kind: "record", record: { type: "agent_start" } })
    await handle.detach()
  })
})

describe("attach rows: end", () => {
  test("#given an attach #when the host closes the session #then session_closed and the events end", async () => {
    const { owner, handle } = await attached({ sessionId: "engine-1", isStreaming: false, pendingDialogs: [] })
    const events = reader(handle.events)
    pushDetached(owner, "session_closed")
    expect(await events.next("session_closed")).toEqual({ kind: "session_closed" })
    expect(await events.next("the end")).toBe("done")
  })

  test("#given an attach #when serveEndpoint runs and the attach detaches #then the endpoint names the session and goes away", async () => {
    const { handle } = await attached(STATE, [], SERVING)
    const served = await handle.serveEndpoint()
    if (served.kind !== "ok") throw new Error(`expected an endpoint, got ${JSON.stringify(served)}`)
    if (process.platform === "win32") {
      expect(existsSync(`${served.value.socketPath}.secret`)).toBe(true)
      expect(await pipeIsOpen(served.value.socketPath)).toBe(true)
    } else {
      expect(existsSync(served.value.socketPath)).toBe(true)
    }
    expect(served.value.sessionRef).toBe(SESSION_ID)
    await handle.detach()
    expect(
      existsSync(process.platform === "win32" ? `${served.value.socketPath}.secret` : served.value.socketPath),
    ).toBe(false)
  })

  test("#given a client built without serveAttach #when serveEndpoint runs #then it answers unsupported{serve_endpoint} as data", async () => {
    const { handle } = await attached()
    expect(failureOf(await handle.serveEndpoint())).toMatchObject({
      code: "unsupported",
      details: { feature: "serve_endpoint" },
    })
    await handle.detach()
  })

  test("#given an attach that already ended #when serveEndpoint runs #then the endpoint it made is closed at once and it answers session_ended", async () => {
    const closed: string[] = []
    const { owner, handle } = await attached(STATE, [], {
      serveAttach: async () => ({
        socketPath: "/served.sock",
        sessionRef: "s",
        close: async () => void closed.push("/served.sock"),
      }),
    })
    const events = reader(handle.events)
    pushDetached(owner, "session_closed")
    for (let event = await events.next("the end"); event !== "done"; event = await events.next("the end"));
    expect(failureOf(await handle.serveEndpoint())).toMatchObject({ code: "session_ended" })
    expect(closed).toEqual(["/served.sock"])
  })

  test("#given a served endpoint #when the far side ends the attach #then the endpoint's private directory and its secret are gone once the events end", async () => {
    const { owner, handle } = await attached(STATE, [], SERVING)
    const served = await handle.serveEndpoint()
    if (served.kind !== "ok") throw new Error(`expected an endpoint, got ${JSON.stringify(served)}`)
    const directory = dirname(served.value.socketPath)
    expect(existsSync(`${served.value.socketPath}.secret`)).toBe(true)
    const events = reader(handle.events)
    pushDetached(owner, "session_closed")
    let event = await events.next("session_closed")
    while (event !== "done" && event.kind !== "session_closed") event = await events.next("session_closed")
    expect(event).toEqual({ kind: "session_closed" })
    expect(await events.next("the end")).toBe("done")
    expect(existsSync(directory)).toBe(false)
  })
})

test.each([0, -1, NaN])(
  "#given deadline %p #when commanding #then nothing is sent or uncertain",
  async (deadlineMs) => {
    const { owner, handle } = await attached()
    const failure = failureOf(await handle.command({ type: "prompt", message: "never" }, { deadlineMs }))
    expect(failure.code).toBe("timeout")
    expect(failure.uncertain).toBeUndefined()
    await handle.detach()
    expect(owner.state.commands).toHaveLength(0)
  },
)

test.each(["timeout", "abort", "detach", "closed"])(
  "#given a written relay command #when %s ends its wait #then its receipt and timers reflect delivery",
  async (end) => {
    const clock = fakeClock()
    const { owner, withheld } = await startModeOwner("ack-no-final", worldWith(STATE))
    const client = clientOn(owner.stateDir, clock)
    const opened = await client.attach(THREAD)
    if (opened.kind !== "ok") throw Error(JSON.stringify(opened))
    const stop = new AbortController()
    const pending = opened.value.command(
      { type: "prompt", message: "once" },
      {
        deadlineMs: end === "timeout" ? 100 : Infinity,
        signal: stop.signal,
      },
    )
    await withheld("final_state")
    await client.devices.list()
    if (end === "timeout") clock.advance(100)
    if (end === "abort") stop.abort()
    if (end === "closed") {
      const read = opened.value.read({ tail: 1 })
      for (const conn of owner.state.conns) conn.close()
      expect(failureOf(await read).uncertain).toBeUndefined()
    }
    if (end === "detach") {
      await opened.value.detach()
      clock.advance(30_000)
    }
    const failure = failureOf(await pending)
    expect(failure.uncertain).toBe(true)
    if (end === "timeout") expect(failure).toMatchObject({ code: "timeout", command_id: expect.any(String) })
    if (end === "abort") expect(failure.code).toBe("cancelled")
    expect(clock.armed()).toBe(0)
    if (end === "detach" || end === "closed") {
      expect(failureOf(await opened.value.command({ type: "prompt", message: "never" })).uncertain).toBeUndefined()
      expect(owner.state.commands).toHaveLength(1)
    }
  },
)
