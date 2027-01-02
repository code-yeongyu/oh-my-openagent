import { afterEach, describe, expect, test } from "bun:test"
import { createOwnDevice } from "../thread/live-surface"
import { DEADLINES } from "./deadlines"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LocalApiError } from "@oh-my-opencode/device-service-core/device-service"
import { AttachClosedError } from "../../../../device-service-core/src/wire"
import { withContractHost } from "../../../../senpi-task/src/runners/rpc-host/testing/contract-host"
import { defaultWorld, type World } from "../../../../device-service-core/test/local-api/conformance/world.ts"
import { reader } from "./attach.test-support"
import { nextActionFor } from "./codes"
import { createLocalAttach } from "./local-attach"
import { handleOf } from "./seams"
import { clientOn, closeClients, failureOf, fakeClock, startOwner } from "./testing/fake-service"
import type { AttachEvent, DeviceRow, JsonObject, SendReceipt } from "./types"

// Rows of a session on THIS device (#13414 local watch): the device service cannot attach the caller to itself
// (peer_not_found), so follow, wait and attach reach its own sessions through the engine's operator endpoint, served
// here by senpi-task's contract host, with the same records and clientMessageId stamps.

afterEach(closeClients)

const SELF = "dev-self"
const KEY = "c2VsZi1zZXNzaW9uLWtleQ"
const THREAD = handleOf(SELF, KEY)

/** The default world with one session on this device, listed under its durable id (the contract host's session). */
const selfWorld = (): World => {
  const world = defaultWorld()
  const [revision] = world.listing.revisions.slice(-1)
  if (revision === undefined) throw new Error("the default world has a listing")
  const row = {
    device: SELF,
    session_id: KEY,
    durable_id: "dur-selected",
    title: "Self session",
    project: "omo",
    path: "/home/user/omo",
    state: "running" as const,
    updated_ms: 1_790_000_000_000,
    source: "live" as const,
    as_of: 1_790_000_100_000,
  }
  return {
    ...world,
    listing: {
      ...world.listing,
      revisions: [...world.listing.revisions.slice(0, -1), { ...revision, rows: [...revision.rows, row] }],
    },
  }
}

const DEVICE: DeviceRow = {
  id: SELF,
  name: "This Mac",
  kind: "cli",
  platform: "darwin",
  online: true,
  last_seen_ms: null,
  caps: { attach: true, machine: false, control: true },
}
const receipt = (id: string): SendReceipt => ({
  thread: THREAD,
  device: DEVICE,
  delivery_id: id,
  lane: "started",
  turn_id: "4",
})

const textDelta = (delta: string, id: string): JsonObject => ({
  type: "message_update",
  clientMessageId: id,
  message: {},
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: {} },
})

const drain = async <E>(events: { readonly next: (what: string) => Promise<E | "done"> }) => {
  const seen: E[] = []
  for (let event = await events.next("an event"); event !== "done"; event = await events.next("an event"))
    seen.push(event)
  return seen
}

describe("a session on this device (local watch)", () => {
  test("#given a self session #when a waited follow runs from a send #then it streams through the operator endpoint and ends on its own turn", async () => {
    const owner = await startOwner(selfWorld())
    await withContractHost({}, async (host) => {
      const client = clientOn(owner.stateDir, fakeClock(), undefined, {
        localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
      })
      const events = reader(client.sessions.follow(THREAD, { from: receipt("cm-9") }))
      await host.snapshotted()
      host.push([
        { type: "agent_start", runId: "run-9" },
        { type: "turn_start", clientMessageId: "cm-9" },
        textDelta("local", "cm-9"),
        { type: "turn_end", clientMessageId: "cm-9" },
        { type: "agent_end", messages: [], willRetry: false, clientMessageId: "cm-9" },
        { type: "agent_settled" },
      ])
      expect(await drain(events)).toEqual([
        { kind: "waiting", state: "turn_running" },
        { kind: "text", delta: "local" },
        { kind: "end", outcome: { reason: "settled", text: "local", turn_id: "4" } },
      ])
    })
  })

  test("#given a self session #when attach opens it #then the snapshot comes from the operator endpoint and records stream", async () => {
    const owner = await startOwner(selfWorld())
    await withContractHost({}, async (host) => {
      const client = clientOn(owner.stateDir, fakeClock(), undefined, {
        localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
      })
      const opened = await client.attach(THREAD)
      if (opened.kind !== "ok") throw new Error(`expected an attach, got ${JSON.stringify(opened)}`)
      expect(opened.value.snapshot.state).toMatchObject({ sessionId: "rpc-1", isStreaming: false })
      const events = reader(opened.value.events)
      host.push([{ type: "agent_start", runId: "run-9" }])
      expect(await events.next("the record")).toEqual({
        kind: "record",
        record: { type: "agent_start", runId: "run-9", sessionId: "rpc-1" },
      })
      await opened.value.detach()
      expect(host.frames.map(({ frame }) => frame["type"])).toContain("release_attachment")
    })
  })

  test("#given a history larger than one unpaged answer #when attach reads it a page at a time #then each page comes from the engine's own paging and an unknown before is refused", async () => {
    const owner = await startOwner(selfWorld())
    const history = Array.from({ length: 6 }, (_, index) => ({ type: "message", id: `e${index + 1}` }))
    await withContractHost({ history, unpagedCap: 3 }, async (host) => {
      const client = clientOn(owner.stateDir, fakeClock(), undefined, {
        localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
      })
      const opened = await client.attach(THREAD)
      if (opened.kind !== "ok") throw new Error(`expected an attach, got ${JSON.stringify(opened)}`)
      const page = async (request: { readonly before?: string; readonly tail: number }) => {
        const read = await opened.value.read(request)
        if (read.kind !== "ok") throw new Error(`expected a page, got ${JSON.stringify(read)}`)
        return { ids: read.value.entries.map((entry) => entry.entry_id), next_before: read.value.next_before }
      }
      expect(await page({ tail: 2 })).toEqual({ ids: ["e5", "e6"], next_before: "e5" })
      expect(await page({ before: "e5", tail: 2 })).toEqual({ ids: ["e3", "e4"], next_before: "e3" })
      expect(await page({ before: "e2", tail: 2 })).toEqual({ ids: ["e1"], next_before: null })
      // The caller's own page, refused by the engine (an unknown before: not_found; a page size below one:
      // invalid_argument), answers invalid_arguments, as the device service's refusal of a read's page does.
      for (const request of [{ before: "no-such-entry", tail: 2 }, { tail: 0 }])
        expect(failureOf(await opened.value.read(request))).toMatchObject({
          code: "invalid_arguments",
          next_action: nextActionFor("invalid_arguments"),
        })
      await opened.value.detach()
    })
  })

  // Ended by this side (detach), or by the endpoint closing first (the connection lost before release answered).
  test.each([
    ["detached", {}],
    ["closed by the endpoint", { afterMutation: "connection_lost" as const }],
  ])(
    "#given an attach %s #when read and command run #then both fail at once with the same failure, never waiting on the ended socket",
    async (_how, ended) => {
      const owner = await startOwner(selfWorld())
      await withContractHost({ history: [{ type: "message", id: "e1" }], ...ended }, async (host) => {
        const client = clientOn(owner.stateDir, fakeClock(), undefined, {
          localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
        })
        const opened = await client.attach(THREAD)
        if (opened.kind !== "ok") throw new Error(`expected an attach, got ${JSON.stringify(opened)}`)
        await opened.value.detach()
        // Bounded by this test's own timeout: a read written to the ended socket would wait out the 30 s request timeout.
        const read = failureOf(await opened.value.read({ tail: 1 }))
        const command = failureOf(await opened.value.command({ type: "get_state" }))
        expect(read).toEqual(command)
        expect(read).toMatchObject({ code: "device_unavailable", details: { local_api_code: "closed" } })
      })
    },
  )

  // Ended by the engine: the session closed, or it left this engine (session_released). The session is gone, not the
  // host, so both answer as the engine would for a session it no longer has (unknown_session), still without waiting.
  test.each<[string, AttachEvent]>([
    ["session_closed", { kind: "session_closed" }],
    ["session_released", { kind: "channel_lost", reason: "peer_detached" }],
  ])(
    "#given an attach whose session the engine ended (%s) #when read and command run #then both fail at once with not_found{session}, not device_unavailable",
    async (type, end) => {
      const owner = await startOwner(selfWorld())
      await withContractHost({ history: [{ type: "message", id: "e1" }] }, async (host) => {
        const client = clientOn(owner.stateDir, fakeClock(), undefined, {
          localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
        })
        const opened = await client.attach(THREAD)
        if (opened.kind !== "ok") throw new Error(`expected an attach, got ${JSON.stringify(opened)}`)
        const events = reader(opened.value.events)
        host.push([{ type }])
        expect(await drain(events)).toEqual([end])
        const read = failureOf(await opened.value.read({ tail: 1 }))
        const command = failureOf(await opened.value.command({ type: "get_state" }))
        expect(read).toEqual(command)
        expect(read).toMatchObject({
          code: "not_found",
          next_action: nextActionFor("not_found"),
          details: { kind: "session", local_api_code: "session_not_found" },
        })
      })
    },
  )

  test("#given a record the engine wrote before its snapshot answer #when attach opens #then the snapshot holds it and only records after the snapshot stream as new", async () => {
    const owner = await startOwner(selfWorld())
    await withContractHost({ beforeSnapshot: [{ type: "agent_start", runId: "covered" }] }, async (host) => {
      const client = clientOn(owner.stateDir, fakeClock(), undefined, {
        localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
      })
      const opened = await client.attach(THREAD)
      if (opened.kind !== "ok") throw new Error(`expected an attach, got ${JSON.stringify(opened)}`)
      const events = reader(opened.value.events)
      host.push([{ type: "agent_start", runId: "after" }])
      expect(await events.next("the first record after the snapshot")).toEqual({
        kind: "record",
        record: { type: "agent_start", runId: "after", sessionId: "rpc-1" },
      })
      await opened.value.detach()
    })
  })

  test("#given another marker before the snapshot's answer #when attach opens #then only what lies before its own marker is left out", async () => {
    const owner = await startOwner(selfWorld())
    const beforeSnapshot = [{ type: "agent_start", runId: "covered" }]
    const afterMarker = [
      { type: "agent_start", runId: "new" },
      { type: "snapshot_marker", markerId: "other" },
    ]
    await withContractHost({ beforeSnapshot, afterMarker }, async (host) => {
      const client = clientOn(owner.stateDir, fakeClock(), undefined, {
        localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
      })
      const opened = await client.attach(THREAD)
      if (opened.kind !== "ok") throw new Error(`expected an attach, got ${JSON.stringify(opened)}`)
      const events = reader(opened.value.events)
      expect(await events.next("the first new record")).toMatchObject({ record: { type: "agent_start", runId: "new" } })
      expect(await events.next("the other marker")).toMatchObject({
        record: { type: "snapshot_marker", markerId: "other" },
      })
      await opened.value.detach()
    })
  })

  // The engine marks a snapshot only for a connection that subscribed, so the attach's own comes without a marker.
  test.each([
    ["marked", {}],
    ["came without a marker", { unmarkedSnapshot: true }],
  ])(
    "#given an attach whose own snapshot %s #when its client asks for one of its own #then that snapshot's marker is a record, in order",
    async (_, options) => {
      const owner = await startOwner(selfWorld())
      await withContractHost(options, async (host) => {
        const client = clientOn(owner.stateDir, fakeClock(), undefined, {
          localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
        })
        const opened = await client.attach(THREAD)
        if (opened.kind !== "ok") throw new Error(`expected an attach, got ${JSON.stringify(opened)}`)
        const events = reader(opened.value.events)
        host.push([{ type: "agent_start" }, { type: "snapshot_marker", markerId: "mine" }, { type: "agent_settled" }])
        const seen = [await events.next("before"), await events.next("the marker"), await events.next("after")]
        expect(
          seen.map((event) => (event !== "done" && event.kind === "record" ? event.record["type"] : event)),
        ).toEqual(["agent_start", "snapshot_marker", "agent_settled"])
        await opened.value.detach()
      })
    },
  )

  /** Attach and follow on a self session both answer device_unavailable{local_engine} with this cause. */
  const expectEngineFailure = async (
    localAttach: ReturnType<typeof createLocalAttach>,
    reason: "not_running" | "unreachable",
  ): Promise<void> => {
    const owner = await startOwner(selfWorld())
    const client = clientOn(owner.stateDir, fakeClock(), undefined, { localAttach })
    const engine = {
      code: "device_unavailable",
      details: { feature: "local_engine", reason, local_api_code: "refused" },
    }
    expect(failureOf(await client.attach(THREAD))).toMatchObject(engine)
    expect(await drain(reader(client.sessions.follow(THREAD, { from: receipt("cm-9") })))).toEqual([
      { kind: "failed", failure: expect.objectContaining(engine) },
    ])
  }
  const withDir = async (body: (dir: string) => Promise<void>): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), "omo-le-"))
    try {
      await body(dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // No engine runs on this device: no operator endpoint at all, or the stale one a killed engine left behind. On POSIX
  // that is a socket file nobody listens on (ECONNREFUSED); on win32 the endpoint's `.secret` outlives the engine's pipe,
  // so the pipe it names is gone (ENOENT on \\.\pipe\...).
  const staleEndpoint = async (socket: string): Promise<void> => {
    if (process.platform === "win32") return writeFile(`${socket}.secret`, randomBytes(32))
    const engine = Bun.spawn(
      [
        process.execPath,
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(socket)}, () => console.log("listening"))`,
      ],
      { stdout: "pipe" },
    )
    await engine.stdout.getReader().read()
    engine.kill("SIGKILL")
    await engine.exited
  }
  test.each([
    ["no operator endpoint", async (_socket: string) => undefined],
    ["a stale operator endpoint", staleEndpoint],
  ])(
    "#given %s on this device #when attach and follow open a self session #then device_unavailable{local_engine, not_running}, not the device service",
    (_how, prepare) =>
      withDir(async (dir) => {
        const socket = join(dir, "rpc.sock")
        await prepare(socket)
        await expectEngineFailure(createLocalAttach({ socket, keyRoot: dir }), "not_running")
      }),
  )

  test("#given an operator endpoint this client may not open (EACCES) #when attach and follow open a self session #then device_unavailable{local_engine, unreachable}, not the device service", () =>
    withDir(async (dir) => {
      const connect = (address: string): Socket => {
        const socket = new Socket()
        queueMicrotask(() =>
          socket.destroy(Object.assign(new Error(`connect EACCES ${address}`), { code: "EACCES", syscall: "connect" })),
        )
        return socket
      }
      // win32 resolves the endpoint through its secret file first; without one it answers not_running before connecting.
      if (process.platform === "win32") await writeFile(join(dir, "rpc.sock.secret"), randomBytes(32))
      await expectEngineFailure(
        createLocalAttach({ socket: join(dir, "rpc.sock"), keyRoot: dir, connect }),
        "unreachable",
      )
    }))

  // POSIX endpoint authentication (win32's secret transport has no proof step): the engine refuses this client's proof.
  test.skipIf(process.platform === "win32")(
    "#given an engine that refuses this client's proof (auth_failed) #when attach and follow open a self session #then device_unavailable{local_engine, unreachable}, not the device service",
    async () => {
      await withContractHost({ auth: true, rejectProof: true }, (host) =>
        expectEngineFailure(createLocalAttach({ socket: host.socket, keyRoot: host.root }), "unreachable"),
      )
    },
  )

  // win32's secret transport sends no handshake request that could lose its connection.
  test.skipIf(process.platform === "win32")(
    "#given an engine that drops the connection during the handshake #when attach opens a self session #then closed, as any request that lost its connection",
    () =>
      withDir(async (dir) => {
        // given
        const socket = join(dir, "rpc.sock")
        const engine = createServer((client) => client.once("data", () => client.destroy()))
        await new Promise<void>((listening) => engine.listen(socket, listening))
        try {
          // when
          const failed = await createLocalAttach({ socket, keyRoot: dir })({
            device: SELF,
            session: KEY,
            durableId: "dur-selected",
          }).catch((error: unknown) => error)

          // then
          expect(failed).toBeInstanceOf(LocalApiError)
          expect(failed).toMatchObject({ code: "closed" })
        } finally {
          await new Promise<void>((closed) => engine.close(() => closed()))
        }
      }),
  )

  test("#given a client built without a local attach #when it follows a self session #then unsupported{local_attach}, not the relay's peer_not_found", async () => {
    const owner = await startOwner(selfWorld())
    const client = clientOn(owner.stateDir, fakeClock())
    const events = reader(client.sessions.follow(THREAD, { from: receipt("cm-9") }))
    expect(await drain(events)).toEqual([
      {
        kind: "failed",
        failure: expect.objectContaining({ code: "unsupported", details: { feature: "local_attach" } }),
      },
    ])
  })
})

test.each(["abort", "deadline"])(
  "#given a local attach opening late after %s #then it releases the socket and clock without dialing the service",
  async (reason) => {
    const owner = await startOwner()
    const clock = fakeClock()
    const controller = new AbortController()
    const release = Promise.withResolvers<void>()
    await withContractHost({}, async (host) => {
      let dials = 0
      const client = clientOn(owner.stateDir, clock, undefined, {
        connect: async () => {
          dials++
          throw new Error("unexpected dial")
        },
        localAttach: async (target) => {
          const handle = await createLocalAttach({ socket: host.socket, keyRoot: host.root })(target)
          await release.promise
          return handle
        },
      })
      const pending = client.attach(handleOf("local", "dur-selected"), { signal: controller.signal, deadlineMs: 100 })
      await Promise.race([host.snapshotted(), pending])
      expect(dials).toBe(0)
      if (reason === "abort") controller.abort()
      else clock.advance(100)
      expect(failureOf(await pending).code).toBe(reason === "abort" ? "cancelled" : "timeout")
      release.resolve()
      await host.disconnected()
      expect(host.frames.at(-1)?.frame.type).toBe("release_attachment")
      expect(clock.armed()).toBe(0)
    })
  },
)

test("#given engine death during local attach #then the stream ends and the handle refuses commands", async () => {
  const owner = await startOwner()
  const clock = fakeClock()
  let opened: Awaited<ReturnType<ReturnType<typeof clientOn>["attach"]>> | undefined
  await withContractHost({}, async (host) => {
    const client = clientOn(owner.stateDir, clock, undefined, {
      localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
    })
    opened = await client.attach(handleOf("local", "dur-selected"))
  })
  if (opened?.kind !== "ok") throw Error(JSON.stringify(opened))
  expect(await Array.fromAsync(opened.value.events)).toContainEqual({ kind: "channel_lost", reason: "closed" })
  expect(failureOf(await opened.value.command({ type: "get_state" })).code).toBe("device_unavailable")
  expect(clock.armed()).toBe(0)
})

test.each(["follow", "wait"] as const)(
  "#given a stalled local %s open #when its deadline expires #then no attach clock remains",
  async (member) => {
    const clock = fakeClock()
    const owner = await startOwner()
    const started = Promise.withResolvers<void>()
    const client = clientOn(owner.stateDir, clock, undefined, {
      localAttach: async (_target, signal) => {
        started.resolve()
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))
        throw Error("cancelled")
      },
    })
    const thread = handleOf("local", "dur-selected")
    const pending =
      member === "wait"
        ? client.sessions.wait(thread, { deadlineMs: 100 })
        : Array.fromAsync(client.sessions.follow(thread, { deadlineMs: 100 }))
    await started.promise
    clock.advance(100)
    await pending
    expect(clock.armed()).toBe(0)
  },
)

test.each([
  ["session_not_attached", { code: "unsupported", reason: "session_not_attached" }],
  // An engine being replaced serves the session again in a moment.
  ["host_draining", { code: "closed", reason: "host_draining" }],
] as const)(
  "#given an attach refused %s #then its code survives without the engine message",
  async (attachRefusal, refusal) => {
    await withContractHost({ attachRefusal }, async (host) => {
      const result = await createLocalAttach({ socket: host.socket, keyRoot: host.root })({
        device: SELF,
        session: KEY,
        durableId: "dur-selected",
      }).catch((error: unknown) => error)
      expect(result).toMatchObject(refusal)
    })
  },
)

test("#given a live local attach #when its client closes #then the engine and the handle let go", async () => {
  const owner = await startOwner()
  await withContractHost({}, async (host) => {
    const client = clientOn(owner.stateDir, fakeClock(), undefined, {
      localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
    })
    const opened = await client.attach(handleOf("local", "dur-selected"))
    if (opened.kind !== "ok") throw Error(JSON.stringify(opened))
    client.close()
    await host.disconnected()
    expect(host.frames.at(-1)?.frame.type).toBe("release_attachment")
    await Array.fromAsync(opened.value.events)
    expect(failureOf(await opened.value.command({ type: "get_state" })).code).toBe("device_unavailable")
  })
})

test("#given a local attach still opening #when its client closes #then the call and later calls answer cancelled", async () => {
  const owner = await startOwner()
  const release = Promise.withResolvers<void>()
  await withContractHost({}, async (host) => {
    let opens = 0
    const client = clientOn(owner.stateDir, fakeClock(), undefined, {
      localAttach: async (target) => {
        opens++
        const handle = await createLocalAttach({ socket: host.socket, keyRoot: host.root })(target)
        await release.promise
        return handle
      },
    })
    const thread = handleOf("local", "dur-selected")
    const pending = client.attach(thread)
    await host.snapshotted()
    client.close()
    expect(failureOf(await pending).code).toBe("cancelled")
    release.resolve()
    await host.disconnected()
    expect(host.frames.at(-1)?.frame.type).toBe("release_attachment")
    expect(failureOf(await client.attach(thread)).code).toBe("cancelled")
    expect(opens).toBe(1)
  })
})

test("#given a prompt the engine answers late #when its command names a deadline #then that one counts, and the default holds without it", async () => {
  const owner = await startOwner()
  await withContractHost({ silent: ["prompt"] }, async (host) => {
    const clock = fakeClock()
    const client = clientOn(owner.stateDir, clock, undefined, {
      localAttach: createLocalAttach({ socket: host.socket, keyRoot: host.root }),
    })
    const opened = await client.attach(handleOf("local", "dur-selected"))
    if (opened.kind !== "ok") throw Error(JSON.stringify(opened))
    const settled: string[] = []
    const ask = (name: string, opts?: { readonly deadlineMs?: number; readonly signal?: AbortSignal }) =>
      opened.value.command({ type: "prompt", message: name }, opts).then((answer) => {
        settled.push(name)
        return failureOf(answer).code
      })
    const stop = new AbortController()
    const usual = ask("usual")
    const patient = ask("patient", { deadlineMs: 600_000 })
    const stopped = ask("stopped", { deadlineMs: 600_000, signal: stop.signal })
    clock.advance(DEADLINES.drive)
    expect(await usual).toBe("timeout")
    expect(settled).toEqual(["usual"])
    stop.abort()
    expect(await stopped).toBe("cancelled")
    clock.advance(600_000)
    expect(await patient).toBe("timeout")
  })
})

test("#given a command with its own wait #when the engine does not answer #then the connection gives up after that wait", () =>
  withContractHost({ silent: ["prompt"] }, async (host) => {
    const attached = await createLocalAttach({ socket: host.socket, keyRoot: host.root })({
      device: SELF,
      session: KEY,
      durableId: "dur-selected",
    })
    await expect(attached.command({ type: "prompt", message: "late" }, { waitMs: 20 })).rejects.toMatchObject({
      code: "request_timeout",
      message: expect.stringContaining("20 ms"),
    })
    await attached.detach()
  }))

test("#given openRemote's own engine leg #when a command names its wait #then it reaches the connection", () =>
  withContractHost({ silent: ["prompt"] }, async (host) => {
    const { attach } = createOwnDevice(
      { agentDir: host.root, socket: host.socket },
      { LocalApiError, AttachClosedError },
    )
    const attached = await attach({ device: "local", session: "dur-selected", durableId: "dur-selected" })
    await expect(attached.command({ type: "prompt", message: "late" }, { waitMs: 20 })).rejects.toMatchObject({
      code: "request_timeout",
    })
    await attached.detach()
  }))

test("#given a command that names a deadline #when it is sent #then the connection is told to wait as long", async () => {
  const owner = await startOwner()
  await withContractHost({}, async (host) => {
    const waits: (number | undefined)[] = []
    const open = createLocalAttach({ socket: host.socket, keyRoot: host.root })
    const client = clientOn(owner.stateDir, fakeClock(), undefined, {
      localAttach: async (target) => {
        const attached = await open(target)
        return {
          ...attached,
          command: (rpc, options) => {
            waits.push(options?.waitMs)
            return attached.command(rpc, options)
          },
          read: (page) => {
            waits.push(page?.waitMs)
            return attached.read(page)
          },
        }
      },
    })
    const opened = await client.attach(handleOf("local", "dur-selected"))
    if (opened.kind !== "ok") throw Error(JSON.stringify(opened))
    for (const deadlineMs of [0, -1, NaN]) {
      const failed = failureOf(await opened.value.command({ type: "prompt", message: "never" }, { deadlineMs }))
      expect(failed.code).toBe("timeout")
      expect(failed.uncertain).toBeUndefined()
      expect(failureOf(await opened.value.read({ tail: 1 }, { deadlineMs })).code).toBe("timeout")
    }
    await opened.value.command({ type: "get_state" }, { deadlineMs: 600_000 })
    await opened.value.command({ type: "get_state" })
    await opened.value.read({ tail: 1 }, { deadlineMs: 600_000 })
    expect(waits).toEqual([600_000, undefined, 600_000])
  })
})

test("#given a page the engine answers late #when a read names its wait #then the connection gives up after that wait", () =>
  withContractHost({ silent: ["get_entries"] }, async (host) => {
    const attached = await createLocalAttach({ socket: host.socket, keyRoot: host.root })({
      device: SELF,
      session: KEY,
      durableId: "dur-selected",
    })
    await expect(attached.read({ tail: 1, waitMs: 20 })).rejects.toMatchObject({
      code: "request_timeout",
      message: expect.stringContaining("20 ms"),
    })
    await attached.detach()
  }))

test("#given a command without an end to its wait #when the engine answers after other work #then its answer comes", () =>
  withContractHost({ silent: ["prompt"] }, async (host) => {
    const attached = await createLocalAttach({ socket: host.socket, keyRoot: host.root })({
      device: SELF,
      session: KEY,
      durableId: "dur-selected",
    })
    const endless = attached.command({ type: "prompt", message: "late" }, { waitMs: Number.POSITIVE_INFINITY }).then(
      () => "answered",
      (error: unknown) => (error instanceof LocalApiError ? error.reason : String(error)),
    )
    const short = attached.command({ type: "prompt", message: "late" }, { waitMs: 20 }).catch(() => "short")
    expect(await Promise.race([endless, short])).toBe("short")
    await attached.detach()
    expect(await endless).toContain("closed")
  }))

test("#given a local command and read in flight #when the socket closes #then only the written command is uncertain", async () => {
  const owner = await startOwner()
  await withContractHost({ silent: ["prompt", "get_entries"] }, async (host) => {
    const socket = new Socket()
    const client = clientOn(owner.stateDir, fakeClock(), undefined, {
      localAttach: createLocalAttach({
        socket: host.socket,
        keyRoot: host.root,
        connect: (address) => socket.connect(address),
      }),
    })
    const opened = await client.attach(handleOf("local", "dur-selected"))
    if (opened.kind !== "ok") throw Error(JSON.stringify(opened))
    const command = opened.value.command({ type: "prompt", message: "once" })
    const read = opened.value.read({ tail: 1 })
    socket.end()
    expect(failureOf(await command)).toMatchObject({ code: "device_unavailable", uncertain: true })
    expect(failureOf(await read).uncertain).toBeUndefined()
    expect(failureOf(await opened.value.command({ type: "prompt", message: "never" })).uncertain).toBeUndefined()
    expect(host.frames.filter(({ frame }) => frame.type === "prompt")).toHaveLength(1)
  })
})
