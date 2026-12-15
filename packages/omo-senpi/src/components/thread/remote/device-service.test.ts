import { describe, expect, jest, setSystemTime, test } from "bun:test"
import {
  connectDeviceService,
  LocalApiError,
  UnsettledCommandError,
  type CommandResult,
  type DeviceService,
  type RemoteAttach,
} from "@oh-my-opencode/device-service-core"
import { withContractHost } from "../../../../../senpi-task/src/runners/rpc-host/testing/contract-host"
import { withCallDeadline } from "../../call-budget/call-deadline"
import type { ThreadReadInput } from "../contracts"
import { answered, closeThread, interruptThread } from "../control/operations"
import { setModelOn } from "../control/set-model"
import { createRelayControl } from "../control/relay-control"
import { createLiveThreadSurface } from "../live-surface"
import { liveReadResult } from "../tools/read-ops"
import { closingPorts } from "./testing/closing-ports"
import { createLazyRemoteSurface } from "../../remote/port/lazy-remote"
import type { JsonObject, RemoteSessionRow, RemoteThreadSurface } from "./ports"
import { createRelaySessionHost } from "../control/relay-session-host"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGatewayStore } from "../gateway/store"
import type { OutboundDelivery } from "../gateway/transport"
import { createRelayTransport } from "./relay-transport"
import { reconcileRemoteReceipt } from "./receipt"
import { fakeRemoteClient } from "../thread-remote-fixture"

// The account these adapter rows run in: this device and b, online, read through the remote client.
const B_ONLINE = fakeRemoteClient({
  state: () => "connected",
  here: "here",
  devices: () => [
    { device: "here", label: "this mac", online: true },
    { device: "b", label: "studio", online: true },
  ],
})

// The thread tools' bodies over the relay control of `row`: what thread_set_model, thread_interrupt, thread_close
// and thread_read send once the device is found online.
const setModelRemote = (surface: RemoteThreadSurface, row: RemoteSessionRow, request: { readonly model: string }) =>
  answered(() => setModelOn(createRelayControl(surface, row), request.model, undefined))
const interruptRemote = (surface: RemoteThreadSurface, row: RemoteSessionRow, turnId: string | undefined) =>
  answered(() => interruptThread(createRelayControl(surface, row), turnId))
const closeRemote = (surface: RemoteThreadSurface, row: RemoteSessionRow) =>
  answered(() => closeThread(createRelayControl(surface, row)))
const readRemote = (surface: RemoteThreadSurface, row: RemoteSessionRow, view: ThreadReadInput) =>
  answered(async () => {
    const control = createRelayControl(surface, row)
    return liveReadResult(control.thread_id, control.title, await control.getMessages(), view)
  })

// An attach whose session stream stays silent: no record, frame or channel loss ever arrives. Its detach answers as a
// real attach's does: the pool detaches an attach nobody holds once its idle bound passes (#13873).
const quietStream = {
  onEvent: () => () => {},
  onFrame: () => () => {},
  onChannelLoss: () => () => {},
  detach: async () => {},
}

function fakeService(results: CommandResult[], sent: unknown[]): DeviceService {
  const attach = {
    command: async (rpc: unknown) => {
      sent.push(rpc)
      const next = results.shift()
      if (next === undefined) throw new Error("no scripted result")
      return next
    },
    read: async () => ({
      entries: [
        { entry_id: "e1", entry: { role: "user", content: "hi" } },
        { entry_id: "e2", too_large: true, bytes: 9 },
      ],
      next_before: null,
    }),
    detached: new Promise(() => {}),
    ...quietStream,
  } as unknown as RemoteAttach
  return {
    status: async () => ({ state: "connected" }),
    thisDevice: async () => ({ id: "here", name: "this mac" }),
    devices: async () => [
      { device: "b", label: "studio", kind: "desktop", platform: "darwin", last_seen_ms: 1, online: true },
    ],
    sessions: async () => ({
      rows: [
        {
          device: "b",
          session_id: "s1",
          title: "t",
          project: "/p",
          path: "/p/s1.jsonl",
          state: "idle",
          updated_ms: 2,
          source: "live",
          as_of: 2,
        },
      ],
      incomplete: ["c"],
    }),
    attach: async () => attach,
    close: () => {},
    closed: new Promise(() => {}),
  } as unknown as DeviceService
}

const state = (outcome: Record<string, unknown>, response?: Record<string, unknown>) =>
  ({
    outcome: { type: "event", kind: "session.command_state", command_id: "c", ...outcome },
    ...(response === undefined ? {} : { response }),
  }) as unknown as CommandResult

const sessionsPort = closingPorts()

describe("device-service adapter of the thread tools' account surface", () => {
  test("#given the device service #when the tools read the account and command b's session #then rows, devices and command outcomes map to the port, with undefined fields dropped from the record", async () => {
    const sent: unknown[] = []
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({
        conn: fakeService(
          [
            state({ state: "engine_applied" }, { turnId: "t1" }),
            state({ state: "engine_refused", reason: "capability_missing", retryable: false }),
            state({ state: "uncertain", reason: "request_gone", retryable: false }),
          ],
          sent,
        ),
        owned: true,
      }),
    })
    expect(await port.thisDevice()).toBe("here")
    expect(await port.devices()).toEqual([
      { device: "b", label: "studio", online: true, platform: "darwin", kind: "desktop", last_seen_ms: 1 },
    ])
    expect((await port.listing?.())?.incomplete).toEqual(["c"])
    expect(await port.sessions()).toEqual([
      {
        device: "b",
        session_id: "s1",
        title: "t",
        project: "/p",
        path: "/p/s1.jsonl",
        state: "idle",
        updated_ms: 2,
        source: "live",
      },
    ])
    expect(
      await port.sessionCommand("b", "s1", { type: "prompt", message: "x", streamingBehavior: undefined }),
    ).toEqual({ kind: "ok", response: { turnId: "t1" } })
    expect(sent).toEqual([{ type: "prompt", message: "x" }])
    expect(await port.sessionCommand("b", "s1", { type: "abort" })).toEqual({
      kind: "refused",
      reason: "capability_missing",
    })
    expect(await port.sessionCommand("b", "s1", { type: "abort" })).toEqual({
      kind: "uncertain",
      reason: "request_gone",
    })
    expect(await port.read("b", "s1", 10)).toEqual({
      kind: "ok",
      response: { entries: [{ role: "user", content: "hi" }] },
    })
  })

  test("#given b's engine endpoint #when create/open/fork send a session-less record to b #then it goes through the device service's endpoint command and its outcome maps to the port", async () => {
    const sent: unknown[] = []
    const answers: Array<() => Promise<CommandResult>> = [
      async () =>
        state(
          { state: "engine_applied" },
          { type: "response", command: "open_session", success: true, data: { sessionId: "s-new" } },
        ),
      async () => state({ state: "engine_refused", reason: "route_unlisted", retryable: false }),
      async () => {
        throw new LocalApiError("peer_not_found", "no such device")
      },
      async () => {
        throw new LocalApiError("request_timeout", "no answer", { command_id: "c" })
      },
    ]
    const service = {
      ...fakeService([], []),
      endpointCommand: async (device: string, rpc: unknown) => {
        sent.push({ device, rpc })
        const next = answers.shift()
        if (next === undefined) throw new Error("no scripted answer")
        return await next()
      },
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service, owned: true }),
    })
    expect(await port.endpointCommand("b", { type: "open_session", cwd: "/p", parent: undefined })).toEqual({
      kind: "ok",
      response: { type: "response", command: "open_session", success: true, data: { sessionId: "s-new" } },
    })
    expect(sent).toEqual([{ device: "b", rpc: { type: "open_session", cwd: "/p" } }])
    expect(await port.endpointCommand("b", { type: "open_session" })).toEqual({
      kind: "refused",
      reason: "route_unlisted",
    })
    expect(await port.endpointCommand("b", { type: "open_session" })).toEqual({
      kind: "refused",
      reason: "peer_not_found",
    })
    expect(await port.endpointCommand("b", { type: "open_session" })).toEqual({
      kind: "uncertain",
      reason: "reply_lost",
    })
  })

  test("#given the CLI views a remote session #when open_session then a command run #then the open rides a short-lived connection that is closed, and the command stays on the long-lived one", async () => {
    const opened: Array<{ service: DeviceService; closed: boolean }> = []
    const connect = async () => {
      const entry = { service: undefined as unknown as DeviceService, closed: false }
      const service = {
        ...fakeService([state({ state: "engine_applied" }, { turnId: "t1" })], []),
        endpointCommand: async () =>
          state(
            { state: "engine_applied" },
            { type: "response", command: "open_session", success: true, data: { sessionId: "s-new" } },
          ),
        close: () => {
          entry.closed = true
        },
        closed: new Promise(() => {}),
      } as unknown as DeviceService
      entry.service = service
      opened.push(entry)
      return { conn: service, owned: true }
    }
    const port = sessionsPort({ version: "0.0.0-test", connect })
    expect(await port.endpointCommand("b", { type: "open_session" })).toEqual({
      kind: "ok",
      response: { type: "response", command: "open_session", success: true, data: { sessionId: "s-new" } },
    })
    expect(opened).toHaveLength(1)
    const openConnection = opened[0]
    if (openConnection === undefined) throw new Error("expected the open to connect once")
    expect(openConnection.closed).toBe(true)
    expect(await port.sessionCommand("b", "s1", { type: "get_state", sessionId: "s1" })).toEqual({
      kind: "ok",
      response: { turnId: "t1" },
    })
    expect(opened).toHaveLength(2)
    const liveConnection = opened[1]
    if (liveConnection === undefined) throw new Error("expected the command to connect again")
    expect(liveConnection.closed).toBe(false)
    expect(openConnection.service).not.toBe(liveConnection.service)
  })

  test("#given the CLI's one shared connection #when open_session then set_model run #then the open leaves the shared connection open and the model is set", async () => {
    // One shared fake with a real close() that marks it closed: a command on it after close is refused closed.
    let closed = false
    const results = [
      state(
        { state: "engine_applied" },
        {
          type: "response",
          command: "get_available_models",
          success: true,
          data: { models: [{ provider: "a", id: "m1" }] },
        },
      ),
      state(
        { state: "engine_applied" },
        { type: "response", command: "set_model", success: true, data: { provider: "a", id: "m1" } },
      ),
      state(
        { state: "engine_applied" },
        {
          type: "response",
          command: "get_state",
          success: true,
          data: { model: { provider: "a", id: "m1" }, thinkingLevel: "off", pendingModelSwitch: null },
        },
      ),
    ]
    const attach = {
      command: async () => {
        if (closed) throw new LocalApiError("closed", "the connection closed")
        const next = results.shift()
        if (next === undefined) throw new Error("no scripted result")
        return next
      },
      read: async () => ({ entries: [], next_before: null }),
      detached: new Promise(() => {}),
      ...quietStream,
    } as unknown as RemoteAttach
    const service = {
      ...fakeService([], []),
      attach: async () => attach,
      endpointCommand: async () =>
        state(
          { state: "engine_applied" },
          { type: "response", command: "open_session", success: true, data: { sessionId: "s-new" } },
        ),
      close: () => {
        closed = true
      },
      closed: new Promise(() => {}),
    } as unknown as DeviceService
    // A borrowed connection with no per-call dialer stays open. The CLI itself dials; that wiring is pinned in remote-session-verbs.test.ts.
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service, owned: false }),
    })
    expect(await port.endpointCommand("b", { type: "open_session" })).toEqual({
      kind: "ok",
      response: { type: "response", command: "open_session", success: true, data: { sessionId: "s-new" } },
    })
    expect(closed).toBe(false)
    const surface: RemoteThreadSurface = {
      sessions: port,
      client: fakeRemoteClient({
        state: () => "connected",
        here: "a",
        devices: () => [{ device: "b", label: "b", online: true }],
      }),
      chain: { stamp: (record: JsonObject) => record },
    }
    expect(
      await setModelRemote(
        surface,
        { device: "b", session_id: "s1", title: "t", project: "/p", path: "/p/s1.jsonl", state: "idle", updated_ms: 2 },
        { model: "a/m1" },
      ),
      // A row whose device publishes no thread id is addressed as <device id>/<listing key> (#14305 U6), never "".
    ).toEqual({
      kind: "ok",
      thread: "b/s1",
      device: "b",
      model: { provider: "a", id: "m1" },
      model_switch: "applied",
      in_effect: { model: { provider: "a", id: "m1" }, thinking_level: "off" },
    })
    expect(closed).toBe(false)
  })

  test("#given a shared connection and a per-call dialer #when a non-open endpoint command is sent #then it rides the shared connection and only open_session dials its own (#12777)", async () => {
    const opened = state(
      { state: "engine_applied" },
      { type: "response", command: "open_session", success: true, data: { sessionId: "s-new" } },
    )
    const connection = () => {
      const seen: string[] = []
      let closed = false
      const conn = {
        ...fakeService([], []),
        endpointCommand: async (_device: string, rpc: { readonly type: string }) => {
          seen.push(rpc.type)
          return opened
        },
        close: () => {
          closed = true
        },
      } as unknown as DeviceService
      return { conn, seen, isClosed: () => closed }
    }
    const shared = connection()
    const dialed: ReturnType<typeof connection>[] = []
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: shared.conn, owned: true }),
      dialEndpoint: async () => {
        const next = connection()
        dialed.push(next)
        return { conn: next.conn, owned: true }
      },
    })
    await port.endpointCommand("b", { type: "fork" })
    await port.endpointCommand("b", { type: "list_sessions" })
    expect(shared.seen).toEqual(["fork", "list_sessions"])
    expect(dialed).toEqual([])
    expect(shared.isClosed()).toBe(false)
    await port.endpointCommand("b", { type: "open_session" })
    expect(shared.seen).toEqual(["fork", "list_sessions"])
    expect(dialed.map((connection) => [connection.seen, connection.isClosed()])).toEqual([[["open_session"], true]])
    expect(shared.isClosed()).toBe(false)
  })

  test("#given b's engine applied a command but its reply says success false #when the outcome maps to the port #then it is refused with the reply's errorCode, else its error, else engine_failed, never ok", async () => {
    const failed = (extra: Record<string, unknown>) =>
      state({ state: "engine_applied" }, { type: "response", command: "set_model", success: false, ...extra })
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({
        conn: {
          ...fakeService(
            [failed({ error: "no such model", errorCode: "x" }), failed({ error: "no such model" }), failed({})],
            [],
          ),
          endpointCommand: async () => failed({ error: "bad cwd", errorCode: "cwd_missing" }),
        } as unknown as DeviceService,
        owned: true,
      }),
    })
    expect(await port.sessionCommand("b", "s1", { type: "set_model", provider: "p", modelId: "m" })).toEqual({
      kind: "refused",
      reason: "x",
    })
    expect(await port.sessionCommand("b", "s1", { type: "set_model", provider: "p", modelId: "m" })).toEqual({
      kind: "refused",
      reason: "no such model",
    })
    expect(await port.sessionCommand("b", "s1", { type: "set_model", provider: "p", modelId: "m" })).toEqual({
      kind: "refused",
      reason: "engine_failed",
    })
    expect(await port.endpointCommand("b", { type: "open_session", cwd: "/gone" })).toEqual({
      kind: "refused",
      reason: "cwd_missing",
    })
  })

  test("#given the default surface #when the sidecar fails to load #then the call rejects, the failure is not cached, and the next call loads again", async () => {
    let loads = 0
    const surface = createLazyRemoteSurface({
      version: "0.0.0-test",
      sender: { kind: "session", id: "caller" },
      loadRuntime: async () => {
        loads += 1
        if (loads === 1) throw new Error("sidecar missing")
        return {
          remoteClient: () => fakeRemoteClient({ state: () => "connected", here: null, devices: () => [] }),
          remoteSessionsPort: () =>
            sessionsPort({
              version: "0.0.0-test",
              connect: async () => ({ conn: fakeService([], []), owned: true }),
            }),
        }
      },
    })
    let first: unknown
    try {
      await surface.sessions.status()
    } catch (error) {
      first = error
    }
    expect(String(first)).toContain("sidecar missing")
    expect(await surface.sessions.status()).toEqual({ state: "connected" })
    expect(loads).toBe(2)
  })
})

describe("device-service adapter: a session created on another device is addressable right after create", () => {
  // The shapes a live relay run returned (2026-11-06): open_session answers the engine's session id (a UUID), while
  // the device's listing, and so session.attach, knows the session only by its stream key, which session.locate maps.
  const ENGINE_ID = "01a1b113-e083-7e39-a563-a85d700e9f66"
  const KEY = "r-hHna8ULeiwDYWgZggvPg"
  const opened = {
    type: "response",
    command: "open_session",
    success: true,
    data: {
      state: {
        sessionId: ENGINE_ID,
        cwd: "/home/u/.omo/hand",
        sessionFile: `/home/u/.omo/hand/agent/sessions/x/2026-11-06T13-37-13-110Z_${ENGINE_ID}.jsonl`,
      },
      sessionId: ENGINE_ID,
    },
  }

  test("#given open_session answers the engine id and the listing lags the new key #when create then get_state run on that thread #then create names the durable id, keeps the listing key as sessionId, and the get_state succeeds", async () => {
    const attached: string[] = []
    let listed = false
    const service = {
      ...fakeService([], []),
      devices: async () => [
        { device: "b", label: "studio", kind: "cli", platform: "linux", last_seen_ms: 1, online: true },
      ],
      endpointCommand: async () => state({ state: "engine_applied" }, opened),
      locate: async (device: string, engineId: string) => {
        if (engineId !== ENGINE_ID) throw new LocalApiError("session_not_found", "no session with that engine id")
        return { device, key: KEY, session: `${device}.${KEY}` }
      },
      attach: async (device: string, sessionId: string) => {
        attached.push(sessionId)
        // The listing has the new key only after its next change: the first attach of the key is refused.
        if (sessionId !== KEY || !listed) {
          listed = sessionId === KEY
          throw new LocalApiError("session_not_found", "no such session in that device's listing")
        }
        return {
          command: async (rpc: Record<string, unknown>) =>
            state(
              { state: "engine_applied" },
              {
                type: "response",
                command: rpc["type"],
                success: true,
                data: { isStreaming: false, sessionId: ENGINE_ID },
              },
            ),
          read: async () => ({ entries: [], next_before: null }),
          detached: new Promise(() => {}),
          ...quietStream,
        } as unknown as RemoteAttach
      },
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service, owned: true }),
      retryDelay: async () => {},
    })
    const created = await createRelaySessionHost(
      { sessions: port, client: B_ONLINE, chain: { stamp: (record: JsonObject) => record } },
      "b",
    ).open({})
    if (created.kind !== "ok" || !("thread" in created)) throw new Error(`create failed: ${JSON.stringify(created)}`)
    expect([created.thread.thread_id, created.thread.sessionId]).toEqual([ENGINE_ID, KEY])
    const status = await port.sessionCommand("b", created.thread.sessionId, {
      type: "get_state",
      sessionId: created.thread.sessionId,
    })
    expect(status.kind).toBe("ok")
    expect(attached.every((id) => id === KEY)).toBe(true)
  })

  test("#given the create reply carries the located session #when the session is created #then no session.locate is sent and the thread is the durable id addressed by that key", async () => {
    const located: string[] = []
    const service = {
      ...fakeService([], []),
      devices: async () => [
        { device: "b", label: "studio", kind: "cli", platform: "linux", last_seen_ms: 1, online: true },
      ],
      endpointCommand: async () => ({
        ...state({ state: "engine_applied" }, opened),
        located: { key: KEY, session: `b.${KEY}` },
      }),
      locate: async (_device: string, engineId: string) => {
        located.push(engineId)
        throw new LocalApiError("session_not_found", "not expected")
      },
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service, owned: true }),
      retryDelay: async () => {},
    })
    const created = await createRelaySessionHost(
      { sessions: port, client: B_ONLINE, chain: { stamp: (record: JsonObject) => record } },
      "b",
    ).open({})
    if (created.kind !== "ok" || !("thread" in created)) throw new Error(`create failed: ${JSON.stringify(created)}`)
    expect([created.thread.thread_id, created.thread.sessionId]).toEqual([ENGINE_ID, KEY])
    expect(located).toEqual([])
  })

  // omo#13748 relay proof (NY2 -> seoul) and remote-tools: `omo remote open` prints <device>/<durable id>; the next verb
  // on that address (`omo remote model`) attached by the durable id, which b's listing does not name, and answered
  // "no session". An attach refused session_not_found is located once and retried on the key the device names.
  // relay-daemon#1350: a device service refuses session.attach with a durable UUID (invalid_request; before it, the
  // attach crashed the service), so a durable id is never sent to attach: it is located first.
  test("#given b knows a session only by its key #when a command addresses it by its durable id #then the id is located once, never attached, and the command runs on that key", async () => {
    const attached: string[] = []
    const located: string[] = []
    const service = {
      ...fakeService([], []),
      locate: async (device: string, id: string) => {
        located.push(id)
        if (id !== ENGINE_ID) throw new LocalApiError("session_not_found", "no session with that id")
        return { device, key: KEY, session: `${device}.${KEY}` }
      },
      attach: async (_device: string, sessionId: string) => {
        attached.push(sessionId)
        if (sessionId !== KEY) throw new LocalApiError("session_not_found", "no such session in that device's listing")
        return {
          command: async (rpc: Record<string, unknown>) =>
            state({ state: "engine_applied" }, { type: "response", command: rpc["type"], success: true, data: {} }),
          read: async () => ({ entries: [], next_before: null }),
          detached: new Promise(() => {}),
          ...quietStream,
        } as unknown as RemoteAttach
      },
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service, owned: true }),
    })
    const first = await port.sessionCommand("b", ENGINE_ID, { type: "get_state" })
    const second = await port.sessionCommand("b", ENGINE_ID, { type: "get_state" })
    expect([first.kind, second.kind]).toEqual(["ok", "ok"])
    expect(located).toEqual([ENGINE_ID])
    expect(attached).toEqual([KEY])
  })

  test("#given a service that refuses an unknown attach address invalid_request #when a command addresses a key the listing lags on #then it is located once and runs on the key the device names", async () => {
    const attached: string[] = []
    const service = {
      ...fakeService([], []),
      locate: async (device: string) => ({ device, key: KEY, session: `${device}.${KEY}` }),
      attach: async (_device: string, sessionId: string) => {
        attached.push(sessionId)
        if (sessionId !== KEY) throw new LocalApiError("invalid_request", "not an attach address")
        return {
          command: async (rpc: Record<string, unknown>) =>
            state({ state: "engine_applied" }, { type: "response", command: rpc["type"], success: true, data: {} }),
          read: async () => ({ entries: [], next_before: null }),
          detached: new Promise(() => {}),
          ...quietStream,
        } as unknown as RemoteAttach
      },
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service, owned: true }),
    })
    expect((await port.sessionCommand("b", "older-engine-id", { type: "get_state" })).kind).toBe("ok")
    expect(attached).toEqual(["older-engine-id", KEY])
  })

  // Relay proof at 6ce7397 (NY2 -> seoul): `omo remote model <device>/<durable id>` attached on the located key but sent
  // the record with sessionId = the durable id, which the receiving endpoint refused `malformed`.
  test("#given a command addressed by a durable id #when it runs on the located key #then the record it sends names that key", async () => {
    const records: Record<string, unknown>[] = []
    const service = {
      ...fakeService([], []),
      locate: async (device: string) => ({ device, key: KEY, session: `${device}.${KEY}` }),
      attach: async () =>
        ({
          command: async (rpc: Record<string, unknown>) => {
            records.push(rpc)
            return state(
              { state: "engine_applied" },
              { type: "response", command: rpc["type"], success: true, data: {} },
            )
          },
          read: async () => ({ entries: [], next_before: null }),
          detached: new Promise(() => {}),
          ...quietStream,
        }) as unknown as RemoteAttach,
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service, owned: true }),
    })
    await port.sessionCommand("b", ENGINE_ID, { type: "set_model", sessionId: ENGINE_ID, provider: "p", modelId: "m" })
    expect(records.map((record) => record["sessionId"])).toEqual([KEY])
  })

  // Review M1 at 6ce7397: a locate that could not answer (b not reachable) is not proof the session is gone, or a close
  // would report a running session already_closed.
  test("#given locate for a durable id fails with a transport code #when a command addresses it #then that code is the refusal, never unknown_session", async () => {
    const service = {
      ...fakeService([], []),
      locate: async () => {
        throw new LocalApiError("host_not_answering", "b did not answer")
      },
      attach: async () => {
        throw new Error("a durable id must never reach attach")
      },
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service, owned: true }),
    })
    expect(await port.sessionCommand("b", ENGINE_ID, { type: "get_state" })).toEqual({
      kind: "refused",
      reason: "host_not_answering",
    })
  })

  test("#given an id b holds under no name #when a command addresses it #then it is refused unknown_session after one locate", async () => {
    const located: string[] = []
    const service = {
      ...fakeService([], []),
      locate: async (_device: string, id: string) => {
        located.push(id)
        throw new LocalApiError("session_not_found", "no session with that id")
      },
      attach: async () => {
        throw new LocalApiError("session_not_found", "no such session in that device's listing")
      },
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service, owned: true }),
    })
    expect(await port.sessionCommand("b", "gone", { type: "get_state" })).toEqual({
      kind: "refused",
      reason: "unknown_session",
    })
    expect(located).toEqual(["gone"])
  })
})

describe("device-service adapter: relay round trips per thread op", () => {
  // The real device service SDK (connectDeviceService, openAttach, the delegated channel) over a scripted local API
  // connection: every frame that leaves this device toward the relay is counted, so each op's round trips are measured.
  const RELAY_FRAMES: ReadonlySet<string> = new Set([
    "session.attach",
    "session.command",
    "session.read",
    "session.locate",
    "session.endpoints",
    "sessions.list",
  ])
  const row: RemoteSessionRow = {
    device: "b",
    session_id: "s1",
    title: "t",
    project: "/p",
    path: "/p/s1.jsonl",
    state: "idle",
    updated_ms: 2,
  }
  // What a create on b answers: the engine's own session id, and the key b's listing names the new session by.
  const CREATED_ENGINE_ID = "01a1b2c4-0000-7000-8000-000000000001"
  const CREATED_KEY = "Ab3dEfGh1jKlMnOpQrStUv"

  // `relayd`: how this device's service and b's host treat an open that asks for its located session (decision 0018
  // amendment 2026-11-06): `located` answers {key, session} on the reply, an `older-host` never adds it, and an
  // `older-local` service refuses the `locate` field as unknown before anything leaves this device.
  function relayWorld(relayd: "located" | "older-host" | "older-local" = "located") {
    const frames: string[] = []
    // Whether each endpoint command this device wrote asked for the located session.
    const locateAsked: boolean[] = []
    const listeners = new Set<(event: JsonObject) => void>()
    const emit = (event: JsonObject) => {
      for (const listener of [...listeners]) listener(event)
    }
    const models: Array<{ provider: string; id: string }> = [
      { provider: "a", id: "m1" },
      { provider: "a", id: "m2" },
    ]
    const engine = {
      model: models[0],
      streaming: false,
      currentTurnId: undefined as string | undefined,
      admitAnswer: undefined as JsonObject | undefined,
    }
    // Every session.command record exactly as the local-API client writes it: the real wire shape.
    const records: JsonObject[] = []
    // Runs before the command's reply when set: an event of the session that lands while the command is in flight.
    let beforeReply: (() => void) | undefined
    // How the next set_model ends instead of applying, and how catalog reads end after it (a channel that lost one reply).
    let nextSet:
      | { readonly state: "uncertain" | "engine_refused"; readonly reason: string; readonly catalogAfter?: string }
      | undefined
    let catalogRefused: string | undefined
    const data = (rpc: JsonObject): JsonObject => {
      switch (rpc["type"]) {
        case "get_state":
          return {
            isStreaming: engine.streaming,
            model: engine.model,
            thinkingLevel: "off",
            pendingModelSwitch: null,
            pendingMessageCount: 0,
            ...(engine.currentTurnId === undefined ? {} : { currentTurnId: engine.currentTurnId }),
          }
        case "admit_external_message":
          return (
            engine.admitAnswer ?? { kind: engine.streaming ? "queued" : "started", turnId: engine.currentTurnId ?? "7" }
          )
        case "get_messages":
          return { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] }
        case "get_available_models":
          return { models: models.map((model) => ({ ...model })) }
        case "set_model":
          engine.model = models.find((model) => model.id === rpc["modelId"]) ?? engine.model
          return { ...engine.model }
        case "prompt":
          return { disposition: "started", turnId: "7" }
        case "interrupt":
          return { interrupted: false }
        case "unload_session":
          return { outcome: "unloaded" }
        default:
          return {}
      }
    }
    // The key b's engine endpoint is listed under. A host restart moves it; a command to the old key is then refused
    // before anything runs: `sync`, this device's service answers `unsupported` (the conformance owner's shape), or
    // `async`, b answers `route_unlisted`.
    let endpointKey = "e1"
    let unlisted: "sync" | "async" = "async"
    // How the next endpoint command ends instead of applying (a lost reply).
    let nextEndpointEnd: { readonly state: "uncertain"; readonly reason: string } | undefined
    const endpointsSent: string[] = []
    // The `<device>.<key>` of every command sent straight to a session (no attach).
    const sessionTargets: string[] = []
    // A service older than #393 part B: it refuses the `{session}` target before sending, as the conformance owner does.
    let sessionTargetRefused = false
    const endpointCommand = async (rpc: JsonObject, commandId: string, asked: boolean, endpoint: string) => {
      frames.push("session.command")
      locateAsked.push(asked)
      endpointsSent.push(endpoint)
      if (asked && relayd === "older-local") throw new LocalApiError("invalid_request", "request has an unknown field")
      if (endpoint !== endpointKey && unlisted === "sync")
        throw new LocalApiError("unsupported", "that endpoint takes no commands")
      const end = endpoint !== endpointKey ? { state: "engine_refused", reason: "route_unlisted" } : nextEndpointEnd
      if (endpoint === endpointKey) nextEndpointEnd = undefined
      if (end !== undefined) {
        queueMicrotask(() =>
          emit({ type: "event", kind: "session.command_state", command_id: commandId, ...end, retryable: false }),
        )
        return commandId
      }
      // b's engine runs an open in a folder it lacks and answers it failed.
      const response =
        rpc["cwd"] === "/gone"
          ? {
              type: "response",
              command: rpc["type"],
              success: false,
              error: "no such folder",
              errorCode: "cwd_not_found",
            }
          : {
              type: "response",
              command: rpc["type"],
              success: true,
              data: { state: { sessionId: CREATED_ENGINE_ID }, sessionId: CREATED_ENGINE_ID },
            }
      const located =
        asked && relayd === "located" ? { located: { key: CREATED_KEY, session: `b.${CREATED_KEY}` } } : {}
      queueMicrotask(() => {
        emit({
          type: "event",
          kind: "session.command_event",
          device: "b",
          command_id: commandId,
          response,
          ...located,
        })
        emit({
          type: "event",
          kind: "session.command_state",
          command_id: commandId,
          state: "engine_applied",
          retryable: false,
        })
      })
      return commandId
    }
    const client = {
      welcome: {
        type: "welcome",
        v: 1,
        service_version: "1.4.0",
        owner: "service",
        server_proof: "p",
        server_nonce: "n",
        capabilities: [],
        state: { state: "connected" },
      },
      request: async (type: string) => {
        frames.push(type)
        if (type === "session.attach") return { attach: "a1" }
        if (type === "session.endpoints") return { endpoints: [endpointKey], primary: endpointKey }
        if (type === "session.locate") return { device: "b", key: CREATED_KEY, session: `b.${CREATED_KEY}` }
        if (type === "status.get") return { state: "connected" }
        if (type === "devices.list")
          return {
            devices: [{ device: "b", label: "studio", kind: "cli", platform: "linux", last_seen_ms: 1, online: true }],
          }
        // A peer send names the device it left from: a local read, never a relay frame.
        if (type === "device.info") return { device: { id: "a", label: "here" } }
        if (type === "session.detach") return {}
        throw new Error(`unexpected request ${type}`)
      },
      onEvent: (listener: (event: JsonObject) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      commandTo: async (
        target:
          | { readonly attach: string }
          | { readonly session: string }
          | { readonly device: string; readonly endpoint: string },
        rpc: JsonObject,
        commandId: string,
        route?: { readonly locate?: true },
      ) => {
        if ("endpoint" in target) return await endpointCommand(rpc, commandId, route?.locate === true, target.endpoint)
        if ("session" in target) {
          sessionTargets.push(target.session)
          if (sessionTargetRefused)
            throw new LocalApiError("unsupported", "this service takes attach and endpoint commands only")
        }
        frames.push("session.command")
        records.push(rpc)
        const scripted =
          rpc["type"] === "set_model"
            ? nextSet
            : rpc["type"] === "get_available_models" && catalogRefused !== undefined
              ? { state: "engine_refused" as const, reason: catalogRefused }
              : undefined
        if (rpc["type"] === "set_model") {
          nextSet = undefined
          if (scripted !== undefined && "catalogAfter" in scripted) catalogRefused = scripted.catalogAfter
        }
        const known =
          rpc["type"] !== "set_model" ||
          models.some((model) => model.provider === rpc["provider"] && model.id === rpc["modelId"])
        const response = known
          ? { type: "response", command: rpc["type"], success: true, data: data(rpc) }
          : { type: "response", command: "set_model", success: false, error: "Model not found" }
        const before = beforeReply
        beforeReply = undefined
        queueMicrotask(() => {
          before?.()
          if (scripted !== undefined)
            return emit({
              type: "event",
              kind: "session.command_state",
              command_id: commandId,
              state: scripted.state,
              reason: scripted.reason,
              retryable: false,
            })
          emit({ type: "event", kind: "session.command_event", device: "b", command_id: commandId, response })
          emit({
            type: "event",
            kind: "session.command_state",
            command_id: commandId,
            state: "engine_applied",
            retryable: false,
          })
        })
        return commandId
      },
      read: async () => {
        frames.push("session.read")
        return { entries: [], next_before: null }
      },
      list: async () => {
        frames.push("sessions.list")
        return { query_id: "q", revision: 1, rows: [], incomplete: [], devices: {} }
      },
      oversizedLines: () => 0,
    }
    // One local API connection per dial over the same service: closing the open's own connection leaves the others up.
    const dial = () => {
      let close!: () => void
      const closed = new Promise<void>((resolve) => {
        close = resolve
      })
      return { ...client, close: () => close(), closed }
    }
    // The host re-established the attach: a new snapshot replaces the session's state.
    const snapshot = () =>
      emit({
        type: "event",
        kind: "session.snapshot",
        attach: "a1",
        attach_id: 2,
        cursor: { marker_id: "m", last_entry_id: null },
        state: {},
        entries: [],
        history_truncated: false,
        oldest_entry_id: null,
      })
    // The clock the port ages held reads by (#14252); a test moves it, nothing waits.
    let clock = 1_000_000
    const port = sessionsPort({
      version: "0.0.0-test",
      now: () => clock,
      connect: () =>
        connectDeviceService({ version: "0.0.0-test", stateDir: "/unused", connect: async () => dial() as never }).then(
          (conn) => ({ conn, owned: true }),
        ),
    })
    const surface: RemoteThreadSurface = { sessions: port, client: B_ONLINE, chain: { stamp: (rpc) => rpc } }
    let seen = 0
    // The relay frames since the last call.
    const take = (): string[] => {
      const sent = frames.slice(seen).filter((frame) => RELAY_FRAMES.has(frame))
      seen = frames.length
      return sent
    }
    // The device's catalog changes after this device read it.
    const removeModel = (id: string) => {
      models.splice(
        models.findIndex((model) => model.id === id),
        1,
      )
    }
    const addModel = (model: { provider: string; id: string }) => {
      models.push(model)
    }
    return {
      port,
      surface,
      advance: (ms: number) => {
        clock += ms
      },
      take,
      snapshot,
      removeModel,
      addModel,
      locateAsked,
      endpointsSent,
      sessionTargets,
      moveEndpoint: (key: string, refusal: "sync" | "async") => {
        endpointKey = key
        unlisted = refusal
      },
      loseNextEndpointReply: () => {
        nextEndpointEnd = { state: "uncertain", reason: "reply_lost" }
      },
      refuseSessionTarget: () => {
        sessionTargetRefused = true
      },
      engine,
      records,
      setEnds: (end: NonNullable<typeof nextSet>) => {
        nextSet = end
      },
      inFlight: (event: () => void) => {
        beforeReply = event
      },
    }
  }

  // The relay transport over the real device-service SDK: what reaches the wire is what the client's command() receives.
  function relayOver(surface: RemoteThreadSurface, callerChainHop?: () => number) {
    const agentDir = mkdtempSync(join(tmpdir(), "relay-wire-"))
    const store = createGatewayStore({ agentDir })
    const transport = createRelayTransport({
      remote: surface,
      store,
      senderProvenance: async () => ({ workspace: "w", project: "p" }),
      ...(callerChainHop === undefined ? {} : { callerChainHop }),
    })
    const send = (extra: Partial<OutboundDelivery> = {}) =>
      transport.deliver({
        sender: { kind: "session", durable_id: "dur-a", name: "a" },
        caller_id: "dur-a",
        target: { kind: "remote", row },
        text: "hello b",
        mode: "auto",
        idempotency_key: `k-${Math.random()}`,
        args: {},
        ...extra,
      })
    const done = async () => {
      transport.dispose()
      await store.dispose()
      rmSync(agentDir, { recursive: true, force: true })
    }
    return { send, done }
  }

  test("#given the caller's run continues a chain at hop 2 #when it sends to b over the device service #then the serialized admit_external_message record on the wire carries chainCount 3 and no remote_origin, and a fresh send carries 1", async () => {
    const w = relayWorld()
    const r = relayOver(w.surface, () => 2)
    try {
      expect(await r.send()).toMatchObject({ kind: "ok", device: "b", delivery: { kind: "new_turn", turn_id: "7" } })
      const admitted = w.records.filter((record) => record["type"] === "admit_external_message")
      expect(admitted).toHaveLength(1)
      const [record = {}] = admitted
      // What the device service serializes (wireRecord drops undefined, keeps finite numbers): the fields senpi's admit-external-message-wire reads.
      expect(JSON.parse(JSON.stringify(record))).toMatchObject({
        type: "admit_external_message",
        sessionId: "s1",
        deliverAs: "followUp",
        chainCount: 3,
        sender: { kind: "agent", session_id: "dur-a", name: "a" },
      })
      expect(typeof record["deliveryId"]).toBe("string")
      expect(Object.keys(record).sort()).toEqual([
        "chainCount",
        "deliverAs",
        "deliveryId",
        "displayText",
        "sender",
        "sessionId",
        "text",
        "type",
      ])
    } finally {
      await r.done()
    }
    const fresh = relayOver(w.surface)
    try {
      expect(await fresh.send()).toMatchObject({ kind: "ok" })
      expect(
        w.records.filter((record) => record["type"] === "admit_external_message").map((record) => record["chainCount"]),
      ).toEqual([3, 1])
    } finally {
      await fresh.done()
    }
  })

  test("#given b is mid-turn on turn 3 when the steer's preflight reads it #when b's turn ends before the record lands and its engine answers turn_conflict #then the send is turn_conflict naming b's current turn, from the engine's answer, and nothing is retried", async () => {
    const w = relayWorld()
    w.engine.streaming = true
    w.engine.currentTurnId = "3"
    // The race: between the preflight get_state and the admit record, b's turn 3 ends and turn 4 runs.
    w.inFlight(() => {
      w.engine.currentTurnId = "4"
      w.engine.admitAnswer = { kind: "turn_conflict", turnId: "4" }
    })
    const r = relayOver(w.surface)
    try {
      expect(await r.send({ mode: "steer", expected_turn_id: "3" })).toMatchObject({
        kind: "error",
        error: { code: "turn_conflict", details: { device: "b", current_turn_id: "4" } },
      })
      const admitted = w.records.filter((record) => record["type"] === "admit_external_message")
      expect(admitted.map((record) => [record["deliverAs"], record["expectedTurnId"]])).toEqual([["steer", "3"]])
    } finally {
      await r.done()
    }
  })

  test.each([
    [
      "a relayd that answers the open with its located session",
      "located",
      ["session.endpoints", "session.command"],
      [true],
    ],
    [
      "an older host relayd that never adds the located session",
      "older-host",
      ["session.endpoints", "session.command", "session.locate", "session.attach"],
      [true],
    ],
    [
      "an older local relayd that refuses the locate field",
      "older-local",
      ["session.endpoints", "session.command", "session.command", "session.locate", "session.attach"],
      [true, false],
    ],
  ] as const)(
    "#given %s #when a thread is created on b #then the open asks for its located session and session.locate runs only when the reply lacks it",
    async (_label, relayd, frames, asked) => {
      const w = relayWorld(relayd)
      const created = await createRelaySessionHost(w.surface, "b").open({})
      if (created.kind !== "ok" || !("thread" in created)) throw new Error(`create failed: ${JSON.stringify(created)}`)
      expect([created.thread.thread_id, created.thread.sessionId]).toEqual([CREATED_ENGINE_ID, CREATED_KEY])
      expect(w.take()).toEqual([...frames])
      expect(w.locateAsked).toEqual([...asked])
    },
  )

  test("#given two named creates on b #when each opens and names its session #then b's endpoint is looked up once, nothing attaches, and each name goes straight to the session the open located", async () => {
    const w = relayWorld()
    for (const name of ["one", "two"]) {
      const created = await createRelaySessionHost(w.surface, "b").open({ name })
      if (created.kind !== "ok") throw new Error(`create failed: ${JSON.stringify(created)}`)
      expect([created.thread.name, created.thread.warnings]).toEqual([name, undefined])
    }
    expect(w.take()).toEqual([
      "session.endpoints",
      "session.command",
      "session.command",
      "session.command",
      "session.command",
    ])
    expect(w.sessionTargets).toEqual([`b.${CREATED_KEY}`, `b.${CREATED_KEY}`])
    expect(w.records.map((record) => [record["type"], record["sessionId"], record["name"]])).toEqual([
      ["set_session_name", CREATED_KEY, "one"],
      ["set_session_name", CREATED_KEY, "two"],
    ])
  })

  test("#given a device service older than #393 part B that refuses a command straight to a session #when a named create runs on b #then nothing ran, so the name goes over an attach and is applied, with no warning", async () => {
    const w = relayWorld()
    w.refuseSessionTarget()
    const created = await createRelaySessionHost(w.surface, "b").open({ name: "one" })
    if (created.kind !== "ok") throw new Error(`create failed: ${JSON.stringify(created)}`)
    expect([created.thread.name, created.thread.warnings]).toEqual(["one", undefined])
    expect(w.sessionTargets).toEqual([`b.${CREATED_KEY}`])
    expect(w.take()).toEqual(["session.endpoints", "session.command", "session.attach", "session.command"])
    expect(w.records.map((record) => [record["type"], record["sessionId"], record["name"]])).toEqual([
      ["set_session_name", CREATED_KEY, "one"],
    ])
  })

  test.each([
    ["this device's service refuses the old key unsupported", "sync"],
    ["b refuses the old key route_unlisted", "async"],
  ] as const)(
    "#given b's host restarted under a new endpoint key and %s #when the next creates open #then the refused open is sent once more on a fresh lookup, the create succeeds, and later opens go to the new key",
    async (_label, refusal) => {
      const w = relayWorld()
      expect((await createRelaySessionHost(w.surface, "b").open({})).kind).toBe("ok")
      w.take()
      w.moveEndpoint("e2", refusal)
      expect((await createRelaySessionHost(w.surface, "b").open({})).kind).toBe("ok")
      expect((await createRelaySessionHost(w.surface, "b").open({})).kind).toBe("ok")
      expect(w.take()).toEqual(["session.command", "session.endpoints", "session.command", "session.command"])
      expect(w.endpointsSent).toEqual(["e1", "e1", "e2", "e2"])
    },
  )

  test("#given b's engine runs an open and answers it failed #when the create is refused #then the open is not sent again and the endpoint key is kept", async () => {
    const w = relayWorld()
    expect((await createRelaySessionHost(w.surface, "b").open({})).kind).toBe("ok")
    w.take()
    expect((await createRelaySessionHost(w.surface, "b").open({ cwd: "/gone" })).kind).toBe("error")
    expect((await createRelaySessionHost(w.surface, "b").open({})).kind).toBe("ok")
    expect(w.take()).toEqual(["session.command", "session.command"])
    expect(w.endpointsSent).toEqual(["e1", "e1", "e1"])
  })

  test("#given an open whose reply is lost #when it ends uncertain #then it is not sent again, and an uncertain resend after a moved key keeps the fresh key, not the stale one", async () => {
    const w = relayWorld()
    expect((await createRelaySessionHost(w.surface, "b").open({})).kind).toBe("ok")
    w.take()
    w.loseNextEndpointReply()
    expect((await createRelaySessionHost(w.surface, "b").open({})).kind).toBe("error")
    expect(w.take()).toEqual(["session.command"])
    w.moveEndpoint("e2", "async")
    w.loseNextEndpointReply()
    expect((await createRelaySessionHost(w.surface, "b").open({})).kind).toBe("error")
    expect((await createRelaySessionHost(w.surface, "b").open({})).kind).toBe("ok")
    expect(w.take()).toEqual(["session.command", "session.endpoints", "session.command", "session.command"])
    expect(w.endpointsSent).toEqual(["e1", "e1", "e1", "e2", "e2"])
  })

  test("#given an existing row of b #when it is opened again #then the open asks for the reopened session's key, which may differ from the row's, and is ok only once that key resolves (#14170)", async () => {
    const w = relayWorld()
    const opened = await createRelaySessionHost(w.surface, "b", row).open({ sessionPath: row.path })
    expect(opened.kind).toBe("ok")
    expect(w.take()).toEqual(["session.endpoints", "session.command"])
    expect(w.locateAsked).toEqual([true])
  })

  test("#given one remote session #when the thread ops run in turn #then the attach is opened once, status and the transcript are read from the device every time, an exact model in the held catalog is one set_model, and each command is one round trip", async () => {
    const w = relayWorld()
    const view = { thread: "s1" } as ThreadReadInput
    const person = relayOver(w.surface)
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["status (cold)", () => w.port.sessionCommand("b", "s1", { type: "get_state", sessionId: "s1" })],
      ["status", () => w.port.sessionCommand("b", "s1", { type: "get_state", sessionId: "s1" })],
      ["view (cold)", () => readRemote(w.surface, row, view)],
      ["view", () => readRemote(w.surface, row, view)],
      // A person's send (omo remote send) goes through the relay transport, the one send path (#13016).
      [
        "send",
        () =>
          person.send({
            sender: { kind: "person", uid: 1, user: "u" },
            caller_id: "person:1",
            text: "x",
            mode: "follow_up",
          }),
      ],
      ["status after send", () => w.port.sessionCommand("b", "s1", { type: "get_state", sessionId: "s1" })],
      ["model (cold catalog)", () => setModelRemote(w.surface, row, { model: "m2" })],
      ["model (exact provider/id)", () => setModelRemote(w.surface, row, { model: "a/m1" })],
      ["model (by id)", () => setModelRemote(w.surface, row, { model: "m2" })],
      ["interrupt", () => interruptRemote(w.surface, row, undefined)],
      ["close", () => closeRemote(w.surface, row)],
    ]
    const measured: Array<[string, string[]]> = []
    try {
      for (const [op, run] of steps) {
        await run()
        measured.push([op, w.take()])
      }
    } finally {
      await person.done()
    }
    expect(measured).toEqual([
      ["status (cold)", ["session.attach", "session.command"]],
      ["status", ["session.command"]],
      ["view (cold)", ["session.command"]],
      ["view", ["session.command"]],
      ["send", ["session.command"]],
      ["status after send", ["session.command"]],
      // #14939: every switch ends with one fresh get_state, which tells an applied switch from one held for compaction.
      ["model (cold catalog)", ["session.command", "session.command", "session.command"]],
      ["model (exact provider/id)", ["session.command", "session.command"]],
      ["model (by id)", ["session.command", "session.command", "session.command"]],
      ["interrupt", ["session.command"]],
      ["close", ["session.command"]],
    ])
  })

  test("#given one remote session #when a close reads its engine's capabilities twice, and again after the host re-establishes the attach #then the attach holds the first answer and the third read goes to the device (#14234)", async () => {
    const w = relayWorld()
    const read = () =>
      w.port.sessionCommand("b", row.session_id, {
        type: "get_protocol_info",
        sessionId: row.session_id,
        observe: true,
      })
    w.take()
    expect((await read()).kind).toBe("ok")
    expect((await read()).kind).toBe("ok")
    expect(w.take()).toEqual(["session.attach", "session.command"])
    w.snapshot()
    expect((await read()).kind).toBe("ok")
    expect(w.take()).toEqual(["session.command"])
  })

  test("#given a held engine capability read #when the clock passes the 10-minute bound #then the next read goes to the device, and one inside the bound is answered locally (#14252)", async () => {
    const w = relayWorld()
    const read = () =>
      w.port.sessionCommand("b", row.session_id, {
        type: "get_protocol_info",
        sessionId: row.session_id,
        observe: true,
      })
    expect((await read()).kind).toBe("ok")
    w.take()
    w.advance(600_000)
    expect(await read()).toMatchObject({ kind: "ok", local: true })
    expect(w.take()).toEqual([])
    w.advance(1)
    expect((await read()).kind).toBe("ok")
    expect(w.take()).toEqual(["session.command"])
  })

  test("#given a held catalog #when the host re-establishes the attach, or does so while the catalog is being read #then the next exact model switch reads the catalog again", async () => {
    const w = relayWorld()
    await setModelRemote(w.surface, row, { model: "m2" })
    w.snapshot()
    w.take()
    w.inFlight(w.snapshot)
    // Each switch ends with its #14939 state read: catalog + set_model + get_state, or set_model + get_state when held.
    await setModelRemote(w.surface, row, { model: "a/m1" })
    expect(w.take()).toEqual(["session.command", "session.command", "session.command"])
    await setModelRemote(w.surface, row, { model: "a/m2" })
    expect(w.take()).toEqual(["session.command", "session.command", "session.command"])
    await setModelRemote(w.surface, row, { model: "a/m1" })
    expect(w.take()).toEqual(["session.command", "session.command"])
  })

  test("#given a held catalog #when the exact set may have run (its reply lost) and the channel then refuses the catalog read #then the answer is idempotency_uncertain, as on dev, and nothing is re-read", async () => {
    const w = relayWorld()
    await setModelRemote(w.surface, row, { model: "m2" })
    w.take()
    w.setEnds({ state: "uncertain", reason: "request_gone", catalogAfter: "host_not_answering" })
    const result = await setModelRemote(w.surface, row, { model: "a/m1" })
    expect(result.kind === "error" ? result.error.code : result.kind).toBe("idempotency_uncertain")
    expect(w.take()).toEqual(["session.command"])
  })

  test("#given a held catalog whose exact model the device replaced #when the set is refused and a fresh catalog matches another model by a later rung #then that model is set, as a fresh catalog would", async () => {
    const w = relayWorld()
    await setModelRemote(w.surface, row, { model: "m2" })
    w.take()
    w.removeModel("m1")
    w.addModel({ provider: "x", id: "a/m1-v2" })
    const result = await setModelRemote(w.surface, row, { model: "a/m1" })
    expect(result.kind === "ok" && "model" in result ? result.model : result).toEqual({ provider: "x", id: "a/m1-v2" })
    // The refused set, the fresh catalog, the rematched set, and the #14939 state read after it.
    expect(w.take()).toEqual(["session.command", "session.command", "session.command", "session.command"])
  })

  test.each([
    [
      "a pattern the held catalog lacks",
      (_w: ReturnType<typeof relayWorld>) => {},
      "zz",
      ["session.command"],
      "model_not_found",
    ],
    [
      "an exact provider/id the device dropped since the catalog was held",
      (w: ReturnType<typeof relayWorld>) => w.removeModel("m1"),
      "a/m1",
      ["session.command", "session.command"],
      "model_not_found",
    ],
  ] as const)(
    "#given a held catalog and %s #when the model is set #then the answer is the one a fresh catalog gives",
    async (_label, change, model, frames, code) => {
      const w = relayWorld()
      await setModelRemote(w.surface, row, { model: "m2" })
      w.take()
      change(w)
      const result = await setModelRemote(w.surface, row, { model })
      expect(result.kind === "error" ? result.error.code : result.kind).toBe(code)
      expect(w.take()).toEqual([...frames])
    },
  )
})

describe("device-service adapter: lost replies and connection lifecycle", () => {
  const lifecycle = () => {
    const calls = { connect: 0, attach: 0, sent: 0 }
    const waits: (number | undefined)[] = []
    let closeService: () => void = () => {}
    let detachAttach: () => void = () => {}
    let commandAnswer: () => Promise<CommandResult> = async () => state({ state: "engine_applied" }, {})
    let attachFailure: Error | undefined
    const service = () => {
      calls.connect += 1
      return {
        status: async () => ({ state: "connected" }),
        attach: async () => {
          calls.attach += 1
          if (attachFailure !== undefined) throw attachFailure
          return {
            command: async (_rpc: unknown, options?: { readonly waitMs?: number }) => {
              calls.sent += 1
              waits.push(options?.waitMs)
              return await commandAnswer()
            },
            read: async () => ({ entries: [], next_before: null }),
            detached: new Promise<string>((resolve) => {
              detachAttach = () => resolve("detached")
            }),
            ...quietStream,
            detach: async () => detachAttach(),
          } as unknown as RemoteAttach
        },
        closed: new Promise<void>((resolve) => {
          closeService = resolve
        }),
        close: () => closeService(),
      } as unknown as DeviceService
    }
    return {
      calls,
      waits,
      connect: async () => ({ conn: service(), owned: true }),
      close: () => closeService(),
      detach: () => detachAttach(),
      answer: (next: () => Promise<CommandResult>) => {
        commandAnswer = next
      },
      failAttach: (error: Error) => {
        attachFailure = error
      },
    }
  }

  test.each([
    ["the session is not on that device", new LocalApiError("session_not_found", "no such session"), "unknown_session"],
    ["the host does not answer the attach", new LocalApiError("host_not_answering", "no answer"), "host_not_answering"],
    ["the connection is lost before the attach", new Error("socket gone"), "attach_failed"],
  ] as const)(
    "#given %s #when a command or a read is made #then each is refused typed with its code and no command is sent",
    async (_label, error, reason) => {
      const l = lifecycle()
      l.failAttach(error)
      const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
      expect(await port.sessionCommand("b", "s1", { type: "abort" })).toEqual({ kind: "refused", reason })
      expect(await port.read("b", "s1", 10)).toEqual({ kind: "refused", reason })
      expect(l.calls.sent).toBe(0)
    },
  )

  test("#given a closed session #when the same prompt goes to this device's engine and to b #then both answer the same code (#12755)", async () => {
    let local: unknown
    await withContractHost({ auth: true, attachRefusal: "unknown_session" }, async (host) => {
      const client = createLiveThreadSurface(undefined, {
        env: { OMO_CODING_AGENT_DIR: host.root, SENPI_RPC_SOCKET: host.socket, SENPI_RPC_KEY_ROOT: host.root },
        statusAll: async () => undefined,
        registry: async () => [],
      })
      local = await client.prompt("rpc-1", "hello", undefined, "dur-selected").then(
        () => "answered",
        (error: unknown) => (error as { code?: unknown }).code,
      )
    })
    const l = lifecycle()
    l.failAttach(new LocalApiError("session_not_found", "no such session"))
    const remote = await sessionsPort({ version: "0.0.0-test", connect: l.connect }).sessionCommand("b", "s1", {
      type: "prompt",
      message: "hello",
    })
    expect(local).toBe("unknown_session")
    expect(remote).toEqual({ kind: "refused", reason: String(local) })
  })

  test.each([
    [
      "the connection closes on a get_state probe",
      "get_state",
      () => Promise.reject(new LocalApiError("closed", "the connection closed")),
      "closed",
    ],
    [
      "a get_messages read times out after sending",
      "get_messages",
      () => Promise.reject(new LocalApiError("request_timeout", "no reply", { command_id: "c1" })),
      "request_timeout",
    ],
    [
      "the relay loses the evidence of a get_messages read",
      "get_messages",
      async () => state({ state: "uncertain", reason: "request_gone", retryable: false }),
      "request_gone",
    ],
    [
      "the attach ends before a get_state probe's reply",
      "get_state",
      () => Promise.reject(new Error("the attach ended before the command settled: closed")),
      "reply_lost",
    ],
  ] as const)(
    "#given %s #when the read-only record fails #then it is refused with its code, never uncertain, since nothing can have run",
    async (_label, type, reply, reason) => {
      const l = lifecycle()
      l.answer(reply)
      const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
      expect(await port.sessionCommand("b", "s1", { type, sessionId: "s1" })).toEqual({ kind: "refused", reason })
    },
  )

  // omo#14130: a command that left this device (transport_confirmed) and lost its final state is delivered_unconfirmed;
  // one that never left keeps today's answers. A read stays a refusal either way: nothing can have run.
  test.each([
    ["prompt", true, { kind: "uncertain", reason: "delivered_unconfirmed" }],
    ["get_state", true, { kind: "refused", reason: "delivered_unconfirmed" }],
    ["prompt", false, { kind: "uncertain", reason: "reply_lost" }],
    ["get_state", false, { kind: "refused", reason: "request_timeout" }],
  ] as const)(
    "#given a %s whose final state never came (delivered: %p) #when its wait ends #then it answers %o",
    async (type, delivered, expected) => {
      const l = lifecycle()
      l.answer(() =>
        Promise.reject(new UnsettledCommandError("c1", 45_000, delivered ? "transport_confirmed" : "queued")),
      )
      const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
      expect(await port.sessionCommand("b", "s1", { type, sessionId: "s1", message: "x" })).toEqual(expected)
      expect(l.calls.sent).toBe(1)
    },
  )

  test("#given no enclosing tool call #when a send and a read are commanded #then each waits under the 60 s tool window", async () => {
    const l = lifecycle()
    const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
    await port.sessionCommand("b", "s1", { type: "prompt", message: "x" })
    await port.sessionCommand("b", "s1", { type: "get_state", sessionId: "s1" })
    expect(l.waits).toEqual([45_000, 30_000])
  })

  test("#given a tool call with 20 s of its budget left #when a send is commanded #then its wait is cut to what is left", async () => {
    const l = lifecycle()
    const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
    await withCallDeadline(Date.now() + 20_000, () => port.sessionCommand("b", "s1", { type: "prompt", message: "x" }))
    const [wait] = l.waits
    expect(wait).toBeLessThanOrEqual(20_000)
    expect(wait).toBeGreaterThan(10_000)
  })

  test("#given a tool call whose budget is spent #when a send is commanded #then it is refused request_timeout and nothing is sent", async () => {
    const l = lifecycle()
    const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
    const spent = await withCallDeadline(Date.now() - 1, () =>
      port.sessionCommand("b", "s1", { type: "prompt", message: "x" }),
    )
    expect(spent).toEqual({ kind: "refused", reason: "request_timeout" })
    expect(l.calls.sent).toBe(0)
  })

  // omo#14130 review M1: the wake path shares the call's budget like every other command.
  const wakingService = (waits: (number | undefined)[]) => () =>
    ({
      status: async () => ({ state: "connected" }),
      carriesWakeMark: true,
      wakeCommand: async (
        _device: string,
        _durableId: string,
        _rpc: unknown,
        options?: { readonly waitMs?: number },
      ) => {
        waits.push(options?.waitMs)
        return state({ state: "engine_applied" }, { kind: "queued" })
      },
      closed: new Promise<void>(() => {}),
      close: () => {},
    }) as unknown as DeviceService
  test.each([
    ["no enclosing tool call", undefined, (wait: number | undefined) => expect(wait).toBe(45_000)],
    [
      "a tool call with 20 s left",
      20_000,
      (wait: number | undefined) => {
        expect(wait).toBeLessThanOrEqual(20_000)
        expect(wait).toBeGreaterThan(10_000)
      },
    ],
  ] as const)("#given %s #when a wake is sent #then its wait is bounded by it", async (_label, left, check) => {
    const waits: (number | undefined)[] = []
    const service = wakingService(waits)
    const port = sessionsPort({ version: "0.0.0-test", connect: async () => ({ conn: service(), owned: true }) })
    const send = port.wake
    if (send === undefined) throw new Error("the device-service port has no wake")
    const wake = () => send("b", "dur-1", { type: "admit_external_message", text: "x" })
    await (left === undefined ? wake() : withCallDeadline(Date.now() + left, wake))
    expect(waits).toHaveLength(1)
    check(waits[0])
  })

  test("#given a tool call whose budget is spent #when a wake is sent #then it is refused request_timeout and nothing is sent", async () => {
    const waits: (number | undefined)[] = []
    const service = wakingService(waits)
    const port = sessionsPort({ version: "0.0.0-test", connect: async () => ({ conn: service(), owned: true }) })
    const spent = await withCallDeadline(Date.now() - 1, async () =>
      port.wake?.("b", "dur-1", { type: "admit_external_message", text: "x" }),
    )
    expect(spent).toEqual({ kind: "refused", reason: "request_timeout" })
    expect(waits).toEqual([])
  })

  // #14623 review M2: the real port's typed transport refusals for a receipt query (the peer cannot be reached) leave a
  // retained confirmed outcome standing; an authorization denial from the peer still wins over it.
  const receiptService = (fail: () => CommandResult | Promise<CommandResult>) => () =>
    ({
      status: async () => ({ state: "connected" }),
      carriesWakeMark: true,
      wakeCommand: async () => await fail(),
      closed: new Promise<void>(() => {}),
      close: () => {},
    }) as unknown as DeviceService
  const confirmed = {
    kind: "ok" as const,
    device: "b",
    thread_id: "dur-1",
    delivery_id: "d-1",
    outcome: { kind: "applied" as const },
  } as unknown as Parameters<typeof reconcileRemoteReceipt>[4]
  const retainedStore = { now: () => 0, reconcileRemoteReceipt: async () => ({ kind: "applied" as const }) }
  test.each([
    [
      "the service cannot find the peer (peer_not_found)",
      () => {
        throw new LocalApiError("peer_not_found", "no such device")
      },
      undefined,
    ],
    ["the call's budget is spent (request_timeout)", () => state({ state: "engine_applied" }, {}), -1],
  ] as const)(
    "#given a confirmed retained receipt #when %s #then the retained outcome is answered, not an error",
    async (_label, fail, left) => {
      const port = sessionsPort({
        version: "0.0.0-test",
        connect: async () => ({ conn: receiptService(fail)(), owned: true }),
      })
      const run = () => reconcileRemoteReceipt(retainedStore, { sessions: port } as never, "caller", "k", confirmed)
      const answer = await (left === undefined ? run() : withCallDeadline(Date.now() + left, run))
      expect(answer).toMatchObject({ outcome: { kind: "applied" } })
    },
  )

  test("#given a confirmed retained receipt #when the peer refuses this device (remote_control_off) #then the denial is answered", async () => {
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({
        conn: receiptService(() => state({ state: "engine_refused", reason: "remote_control_off" }))(),
        owned: true,
      }),
    })
    const answer = await reconcileRemoteReceipt(retainedStore, { sessions: port } as never, "caller", "k", confirmed)
    expect(answer).toMatchObject({ kind: "error" })
  })

  // omo#14130 review L1: an attach that never settles cannot hold the call past its budget either.
  test("#given an attach that never settles #when a command is sent inside a 50 ms budget #then it is refused request_timeout at the budget", async () => {
    const service = () =>
      ({
        status: async () => ({ state: "connected" }),
        attach: () => new Promise<never>(() => {}),
        locate: () => new Promise<never>(() => {}),
        closed: new Promise<void>(() => {}),
        close: () => {},
      }) as unknown as DeviceService
    const port = sessionsPort({ version: "0.0.0-test", connect: async () => ({ conn: service(), owned: true }) })
    const answer = await withCallDeadline(Date.now() + 50, () =>
      port.sessionCommand("b", "s1", { type: "prompt", message: "x" }),
    )
    expect(answer).toEqual({ kind: "refused", reason: "request_timeout" })
  })

  // omo#14130 review round 2 (L3): a create on another device shares the call's budget too.
  const endpointService = (waits: (number | undefined)[]) => () =>
    ({
      status: async () => ({ state: "connected" }),
      endpointCommand: async (_device: string, _rpc: unknown, options?: { readonly waitMs?: number }) => {
        waits.push(options?.waitMs)
        return state({ state: "engine_applied" }, { sessionId: "made" })
      },
      closed: new Promise<void>(() => {}),
      close: () => {},
    }) as unknown as DeviceService
  test("#given no enclosing call, then 20 s left, then a spent budget #when an endpoint command is sent #then its wait is 45 s, then cut, then nothing is sent", async () => {
    const waits: (number | undefined)[] = []
    const service = endpointService(waits)
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service(), owned: true }),
      dialEndpoint: async () => ({ conn: service(), owned: true }),
    })
    const open = () => port.endpointCommand("b", { type: "open_session" })
    await open()
    await withCallDeadline(Date.now() + 20_000, open)
    expect(await withCallDeadline(Date.now() - 1, open)).toEqual({ kind: "refused", reason: "request_timeout" })
    expect(waits).toHaveLength(2)
    expect(waits[0]).toBe(45_000)
    expect(waits[1]).toBeLessThanOrEqual(20_000)
    expect(waits[1]).toBeGreaterThan(10_000)
  })

  // omo#14130 review round 5 (M1): train 1's direct session command (a named create's set_session_name) shares the budget.
  const directService = (waits: (number | undefined)[]) => () =>
    ({
      status: async () => ({ state: "connected" }),
      sessionCommand: async (_device: string, _key: string, _rpc: unknown, options?: { readonly waitMs?: number }) => {
        waits.push(options?.waitMs)
        return state({ state: "engine_applied" }, { type: "response", success: true })
      },
      closed: new Promise<void>(() => {}),
      close: () => {},
    }) as unknown as DeviceService
  test("#given no enclosing call, then 20 s left, then a spent budget #when a direct session command is sent #then its wait is 45 s, then cut, then nothing is sent", async () => {
    const waits: (number | undefined)[] = []
    const service = directService(waits)
    const port = sessionsPort({ version: "0.0.0-test", connect: async () => ({ conn: service(), owned: true }) })
    const rename = () =>
      port.sessionCommand("b", "rk-1", { type: "set_session_name", sessionId: "rk-1", name: "n" }, { direct: true })
    await rename()
    await withCallDeadline(Date.now() + 20_000, rename)
    expect(await withCallDeadline(Date.now() - 1, rename)).toEqual({ kind: "refused", reason: "request_timeout" })
    expect(waits).toHaveLength(2)
    expect(waits[0]).toBe(45_000)
    expect(waits[1]).toBeLessThanOrEqual(20_000)
    expect(waits[1]).toBeGreaterThan(10_000)
  })

  // omo#14130 review round 3: the dial and the post-create locate count against the call's budget too.
  test("#given a dial that takes 60 ms of a 100 ms budget #when an open is sent #then its wait is sized from what is left", async () => {
    const waits: (number | undefined)[] = []
    const service = endpointService(waits)
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service(), owned: true }),
      // The dial spends 60 ms of the budget on a controlled clock (the deadline and commandWaitMs read
      // Date.now()); a real sleep let a loaded runner overrun the whole budget before the open was sent.
      dialEndpoint: async () => {
        setSystemTime(new Date(Date.now() + 60))
        return { conn: service(), owned: true }
      },
    })
    setSystemTime(new Date(Date.now()))
    try {
      await withCallDeadline(Date.now() + 100, () => port.endpointCommand("b", { type: "open_session" }))
    } finally {
      setSystemTime()
    }
    expect(waits).toHaveLength(1)
    expect(waits[0]).toBeLessThanOrEqual(45)
  })

  test("#given a create reply that names no key and a locate that never answers #when locate runs inside a 50 ms budget #then it is refused request_timeout at the budget", async () => {
    const service = () =>
      ({
        status: async () => ({ state: "connected" }),
        locate: () => new Promise<never>(() => {}),
        closed: new Promise<void>(() => {}),
        close: () => {},
      }) as unknown as DeviceService
    const port = sessionsPort({ version: "0.0.0-test", connect: async () => ({ conn: service(), owned: true }) })
    const located = await withCallDeadline(Date.now() + 50, () => port.locate("b", "engine-1"))
    expect(located).toEqual({ kind: "refused", reason: "request_timeout" })
  })

  test("#given a created session its device never lists #when locate waits for its attach inside a 100 ms budget #then it gives up with the budget, not after 20 s", async () => {
    const service = () =>
      ({
        status: async () => ({ state: "connected" }),
        attach: async () => {
          throw new LocalApiError("session_not_found", "not listed yet")
        },
        closed: new Promise<void>(() => {}),
        close: () => {},
      }) as unknown as DeviceService
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service(), owned: true }),
      retryDelay: async () => {},
    })
    const started = Date.now()
    const located = await withCallDeadline(Date.now() + 100, () => port.locate("b", "engine-1", "rk-made"))
    expect(located).toEqual({ kind: "ok", sessionId: "rk-made" })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  // omo#14130 review round 2 (L4): an attach that settles after the budget ran out is released, so the pool detaches it.
  test("#given an attach that settles after the call's budget ran out #when it settles #then its hold is released and the pool detaches it", async () => {
    let settle!: (attached: RemoteAttach) => void
    const attaching = new Promise<RemoteAttach>((resolve) => {
      settle = resolve
    })
    let detached!: () => void
    const detachedOnce = new Promise<void>((resolve) => {
      detached = resolve
    })
    const service = () =>
      ({
        status: async () => ({ state: "connected" }),
        attach: () => attaching,
        closed: new Promise<void>(() => {}),
        close: () => {},
      }) as unknown as DeviceService
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: service(), owned: true }),
      attachIdleMs: 0,
    })
    const refused = await withCallDeadline(Date.now() + 20, () =>
      port.sessionCommand("b", "s1", { type: "prompt", message: "x" }),
    )
    expect(refused).toEqual({ kind: "refused", reason: "request_timeout" })
    settle({
      detached: new Promise(() => {}),
      onEvent: () => () => {},
      detach: async () => detached(),
    } as unknown as RemoteAttach)
    const timeout = new Promise<string>((resolve) => setTimeout(() => resolve("never detached"), 2_000))
    expect(await Promise.race([detachedOnce.then(() => "detached"), timeout])).toBe("detached")
  })

  test("#given a record that is not JSON #when it is commanded #then it is refused before any attach or send", async () => {
    const l = lifecycle()
    const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
    expect(await port.sessionCommand("b", "s1", { type: "prompt", message: Number.NaN })).toEqual({
      kind: "refused",
      reason: "invalid_record",
    })
    expect(l.calls.attach).toBe(0)
    expect(l.calls.sent).toBe(0)
  })

  test.each([
    ["the attach ends before the reply", () => Promise.reject(new Error("the attach ended before its reply: closed"))],
    [
      "the local API times out after sending",
      () => Promise.reject(new LocalApiError("request_timeout", "no reply", { command_id: "c1" })),
    ],
    // Client-raised codes with no command_id that the connection can fail a pending command with after sending it.
    [
      "the local connection closes after sending",
      () => Promise.reject(new LocalApiError("closed", "the connection closed")),
    ],
    [
      "the service breaks the protocol after sending",
      () => Promise.reject(new LocalApiError("protocol_violation", "a response to no pending request")),
    ],
    ["the service fails internally", () => Promise.reject(new LocalApiError("internal", "owner error"))],
  ] as const)(
    "#given %s #when a command was sent #then the outcome is uncertain, never an error to retry, and it is sent once",
    async (_label, reply) => {
      const l = lifecycle()
      l.answer(reply)
      const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
      expect(await port.sessionCommand("b", "s1", { type: "prompt", message: "x" })).toEqual({
        kind: "uncertain",
        reason: "reply_lost",
      })
      expect(l.calls.sent).toBe(1)
    },
  )

  test.each(["not_attached", "command_id_conflict", "method_unclassified", "message_too_long"] as const)(
    "#given the local API refuses a command with %s before running it #when it answers #then the outcome is refused with its code",
    async (code) => {
      const l = lifecycle()
      l.answer(() => Promise.reject(new LocalApiError(code, "refused before dispatch")))
      const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
      expect(await port.sessionCommand("b", "s1", { type: "abort" })).toEqual({ kind: "refused", reason: code })
    },
  )

  test("#given the proven connection closes #when the next call runs #then a new connection is made", async () => {
    const l = lifecycle()
    const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
    await port.status()
    const closed = new Promise<void>((resolve) => queueMicrotask(resolve))
    l.close()
    await closed
    await Promise.resolve()
    await port.status()
    expect(l.calls.connect).toBe(2)
  })

  test("#given a session's attach ends #when the next command for that session runs #then a new attach is opened", async () => {
    const l = lifecycle()
    const port = sessionsPort({ version: "0.0.0-test", connect: l.connect })
    await port.sessionCommand("b", "s1", { type: "abort" })
    await port.sessionCommand("b", "s1", { type: "abort" })
    expect(l.calls.attach).toBe(1)
    l.detach()
    await Promise.resolve()
    await Promise.resolve()
    await port.sessionCommand("b", "s1", { type: "abort" })
    expect(l.calls.attach).toBe(2)
  })
})

test("#given this device's service cannot be reached #when a record goes straight to a session (direct) #then it is refused as the attach path refuses it, never uncertain, since nothing was sent", async () => {
  const port = sessionsPort({
    version: "0.0.0-test",
    connect: () => Promise.reject(new Error("the local api socket is gone")),
  })
  const rpc = { type: "set_session_name", sessionId: "s1", name: "n" }
  const attached = await port.sessionCommand("b", "s1", rpc)
  expect(attached.kind).toBe("refused")
  expect(await port.sessionCommand("b", "s1", rpc, { direct: true })).toEqual(attached)
})

test("#given thread_list asks for this device's id and name together #when both run in parallel #then device.info is read once (#13394 review LOW)", async () => {
  let reads = 0
  const service = {
    thisDevice: async () => {
      reads += 1
      return { id: "here", name: "this mac" }
    },
    closed: new Promise(() => {}),
  } as unknown as DeviceService
  const port = sessionsPort({
    version: "0.0.0-test",
    connect: async () => ({ conn: service, owned: false }),
  })
  expect(await Promise.all([port.thisDevice(), port.thisDeviceName?.()])).toEqual(["here", "this mac"])
  expect(reads).toBe(1)
})

// #13873: the pool detaches an attach nobody holds once its idle bound passes. The timer is the port's: the file's double
// answers that detach as a real attach does, and a closed port leaves no timer to fire into a later test.
describe("device-service adapter: an idle attach's detach timer", () => {
  const IDLE_MS = 1_000
  const counting = (detaches: string[]) => {
    const conn = fakeService([state({ state: "engine_applied" }, {}), state({ state: "engine_applied" }, {})], [])
    let attaches = 0
    const service = {
      ...conn,
      attach: async (device: string, sessionId: string) => {
        attaches += 1
        const attached = await conn.attach(device, sessionId)
        return {
          ...attached,
          detach: async () => {
            detaches.push(sessionId)
            await attached.detach()
          },
        }
      },
    } as unknown as DeviceService
    return { service, attaches: () => attaches }
  }

  test("#given a command released its attach #when the idle bound passes #then the attach is detached and the next command attaches again", async () => {
    jest.useFakeTimers()
    try {
      const detaches: string[] = []
      const counted = counting(detaches)
      const port = sessionsPort({
        version: "0.0.0-test",
        connect: async () => ({ conn: counted.service, owned: true }),
        attachIdleMs: IDLE_MS,
      })
      expect((await port.sessionCommand("b", "s1", { type: "get_state" })).kind).toBe("ok")
      jest.advanceTimersByTime(IDLE_MS)
      expect(detaches).toEqual(["s1"])
      expect((await port.sessionCommand("b", "s1", { type: "get_state" })).kind).toBe("ok")
      expect(counted.attaches()).toBe(2)
    } finally {
      jest.useRealTimers()
    }
  })

  test("#given a command released its attach #when the port closes and the idle bound passes #then no timer is left and no detach runs", async () => {
    jest.useFakeTimers()
    try {
      const detaches: string[] = []
      const counted = counting(detaches)
      const port = sessionsPort({
        version: "0.0.0-test",
        connect: async () => ({ conn: counted.service, owned: true }),
        attachIdleMs: IDLE_MS,
      })
      expect((await port.sessionCommand("b", "s1", { type: "get_state" })).kind).toBe("ok")
      expect(jest.getTimerCount()).toBe(1)
      await port.close?.()
      expect(jest.getTimerCount()).toBe(0)
      jest.advanceTimersByTime(IDLE_MS)
      expect([detaches, counted.attaches()]).toEqual([[], 1])
    } finally {
      jest.useRealTimers()
    }
  })
})

// #13873, the path the shards hit: a test's idle detach timer outlived its test and fired into a later one. The file's
// teardown closes every port it made, which clears that timer; this runs the same teardown inside one test, so it holds
// whatever order or filter the suite runs in.
test("#given a command released its attach #when the file's per-test teardown runs #then no idle detach timer is left to fire", async () => {
  jest.useFakeTimers()
  try {
    const port = sessionsPort({
      version: "0.0.0-test",
      connect: async () => ({ conn: fakeService([state({ state: "engine_applied" }, {})], []), owned: true }),
    })
    expect((await port.sessionCommand("b", "s1", { type: "get_state" })).kind).toBe("ok")
    expect(jest.getTimerCount()).toBe(1)
    await sessionsPort.closeOpened()
    expect(jest.getTimerCount()).toBe(0)
  } finally {
    jest.useRealTimers()
  }
})
