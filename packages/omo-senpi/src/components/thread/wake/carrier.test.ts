import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { WAKE_LEASE_MS } from "../gateway/constants"
import { createInboxDrain } from "../gateway/drain"
import type { IntakeAdmission } from "../gateway/intake-admission"
import { processStartTime } from "../gateway/process-identity"
import type { GatewayStore } from "../gateway/store"
import { createGatewayHarness, type GatewayHarness } from "../gateway/testing/harness"
import { FakeSessionRuntime } from "../gateway/testing/fake-runtime"
import type { ProcessIdentity } from "../gateway/types"
import { createCarrier, type Carrier, type CarrierEvent } from "./carrier"
import { connectCarrierHost } from "./carrier-connection"
import {
  ASKED_AT_TURN_END,
  BACKGROUND,
  FINISHED,
  HOST_STAMPED,
  OPEN_QUESTION,
  PARKED_APPROVAL,
  STALLED,
  STOPPED,
  STREAMING,
  startFakeEngineHost,
  type FakeEngineHost,
  type FakeEngineOptions,
} from "./testing/fake-engine-host"
import { recordUnloadEffect, writeSessionFile } from "./testing/fake-wake-host"

// The carrier (#13037 A3.1.3 to A3.1.8, A3.2): it lifts a woken session's gate, sends the engine's wake, reads
// "finished" and hands the session back quietly, and follows the held rule and the 30 minute rule, over a real store
// and an engine host that answers with the close probe's measured replies.

let harness: GatewayHarness | undefined
let host: FakeEngineHost | undefined
const carriers: Carrier[] = []
afterEach(async () => {
  for (const carrier of carriers.splice(0)) await carrier.stop()
  await host?.close()
  host = undefined
  await harness?.dispose()
  harness = undefined
})

type Setup = {
  readonly h: GatewayHarness
  readonly fake: FakeEngineHost
  readonly store: GatewayStore
  readonly sessions: string
  readonly carrier: Carrier
  readonly events: CarrierEvent[]
  /** Resolves on the first event matching `match`, armed before the trigger; fails after 5 s. */
  readonly next: (match: (event: CarrierEvent) => boolean, what: string) => Promise<CarrierEvent>
  /** Writes the session file and queues one same-device row for it: the queued row every open needs (A7.2.3). */
  readonly path: (id: string) => string
  /** Writes the session file only, with no queued row. */
  readonly file: (id: string) => string
  /** Queues one row for the session from another device, through the intake. */
  readonly intakeRow: (id: string, deliveryId: string) => Promise<void>
}

async function setup(
  options: FakeEngineOptions & {
    readonly wakeLimit?: number
    readonly sameDevice?: () => boolean
    readonly remoteWake?: () => boolean
    readonly admitIntake?: (device: string) => Promise<IntakeAdmission>
    readonly storeWrap?: (store: GatewayStore) => GatewayStore
    readonly schedule?: (run: () => void, ms: number) => () => void
    readonly memoryHeadroom?: () => number | undefined
    readonly memoryFloor?: () => number
    readonly foregroundHolder?: (durableId: string) => boolean
    readonly onError?: (error: unknown) => void
  } = {},
): Promise<Setup> {
  const h = (harness = createGatewayHarness())
  const fake = (host = await startFakeEngineHost(options))
  const store = options.storeWrap === undefined ? h.store() : options.storeWrap(h.store())
  const sessions = join(h.agentDir, "sessions")
  const events: CarrierEvent[] = []
  const waiters: {
    readonly match: (event: CarrierEvent) => boolean
    readonly resolve: (event: CarrierEvent) => void
  }[] = []
  const next = (match: (event: CarrierEvent) => boolean, what: string): Promise<CarrierEvent> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`waited 5s for ${what}, never fired`)), 5_000)
      waiters.push({
        match,
        resolve: (event) => {
          clearTimeout(timer)
          resolve(event)
        },
      })
    })
  const carrier = createCarrier({
    store,
    sessionsDirectory: sessions,
    ensureHost: async () => undefined,
    connect: () => connectCarrierHost({ socket: fake.socketPath, keyRoot: () => h.agentDir }),
    wakeLimit: () => options.wakeLimit ?? 0,
    sameDevice: options.sameDevice ?? (() => true),
    ...(options.remoteWake === undefined ? {} : { remoteWake: options.remoteWake }),
    ...(options.admitIntake === undefined ? {} : { admitIntake: options.admitIntake }),
    ...(options.memoryHeadroom === undefined ? {} : { memoryHeadroom: options.memoryHeadroom }),
    ...(options.memoryFloor === undefined ? {} : { memoryFloor: options.memoryFloor }),
    ...(options.foregroundHolder === undefined ? {} : { foregroundHolder: options.foregroundHolder }),
    schedule: options.schedule ?? (() => () => undefined),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
    onEvent: (event) => {
      events.push(event)
      for (const waiter of waiters.splice(0)) {
        if (waiter.match(event)) waiter.resolve(event)
        else waiters.push(waiter)
      }
    },
  })
  carriers.push(carrier)
  const paths = new Map<string, string>()
  // A row queued for the session is what every open needs (A7.2.3), so `path` queues one and the carrier the tests
  // drive waits for those writes before it acts: the fixture's own ordering, never a timer.
  const queueing: Promise<unknown>[] = []
  let sender: ReturnType<GatewayHarness["session"]> | undefined
  const file = (id: string): string => {
    let found = paths.get(id)
    if (found === undefined) {
      found = writeSessionFile(sessions, id)
      paths.set(id, found)
    }
    return found
  }
  const settled = async <T>(run: () => Promise<T>): Promise<T> => {
    while (queueing.length > 0) await Promise.all(queueing.splice(0))
    return await run()
  }
  const waited: Carrier = {
    wake: (id) => settled(() => carrier.wake(id)),
    evaluate: (id) => settled(() => carrier.evaluate(id)),
    sweep: () => settled(() => carrier.sweep()),
    stop: () => carrier.stop(),
  }
  return {
    h,
    fake,
    store,
    sessions,
    carrier: waited,
    events,
    next,
    path: (id) => {
      const known = paths.has(id)
      const found = file(id)
      if (!known) {
        h.phantom(id)
        const from = (sender ??= h.session("row-sender"))
        queueing.push(
          from.engine
            .deliver({ sender: { kind: "session", durable_id: "row-sender" }, target: id, text: `to ${id}` })
            .then((sent) => {
              if (sent.kind !== "ok") throw new Error(`queueing a same-device row for ${id} answered ${sent.kind}`)
            }),
        )
      }
      return found
    },
    file,
    intakeRow: async (id, deliveryId) => {
      file(id)
      const outcome = await store.intake({
        now: h.clock.now,
        attested_device: "dev-b",
        record: {
          sessionId: id,
          deliveryId,
          text: deliveryId,
          displayText: deliveryId,
          sender: { kind: "agent", session_id: "sender-s" },
          deliverAs: "followUp",
          chainCount: 1,
        },
        provenance: { workspace: "remote", project: "remote" },
        target_session_kind: "interactive",
      })
      if (outcome.kind !== "queued") throw new Error(`the intake for ${id} answered ${outcome.kind}`)
    },
  }
}

const sent = (fake: FakeEngineHost, type: string) => fake.frames.filter((frame) => frame.type === type)

/** senpi's published holder record of this process for the session file, as a standalone terminal. */
function writeHolderRecord(
  sessionFile: string,
  durableId: string,
  options: { readonly pid?: number; readonly cwd?: string; readonly hostInstance?: string } = {},
): string {
  const directory = join(dirname(sessionFile), "session-holders", encodeURIComponent(durableId))
  mkdirSync(directory, { recursive: true })
  const path = join(directory, `${options.pid ?? process.pid}.json`)
  writeFileSync(
    path,
    JSON.stringify({
      pid: options.pid ?? process.pid,
      bootAtMs: 0,
      processStartedAtMs: Math.floor(Date.now() - process.uptime() * 1_000),
      cwd: options.cwd ?? "/work/project",
      ...(options.hostInstance === undefined ? {} : { host_instance: options.hostInstance }),
    }),
  )
  return path
}

describe("the carrier lifts, reads finished, and hands back", () => {
  test("#given this process is the session's own standalone foreground holder #when its queued row is woken #then nothing opens, the request stays, and the wake after the session's own drain admitted the row ends it", async () => {
    const { fake, store, carrier, path } = await setup({ foregroundHolder: (durableId) => durableId === "foreground" })
    const file = path("foreground")
    writeHolderRecord(file, "foreground")
    // The offline sender's same-device wake asked for the session: the request this process's carrier must leave alone.
    expect((await store.woken.request({ durable_id: "foreground", session_file: file })).kind).toBe("requested")

    expect(await carrier.wake("foreground")).toEqual({ kind: "busy", code: "foreground_holder" })
    expect(sent(fake, "open_session")).toEqual([])
    expect(sent(fake, "wake")).toEqual([])
    expect(await store.woken.list()).toMatchObject([{ durable_id: "foreground", state: "requested" }])
    const [queued] = await store.list({ target_durable_id: "foreground" })
    if (queued === undefined) throw new Error("no row was queued for the foreground session")

    // The session's own control-endpoint drain receives the queued row; the wake after it finds nothing queued.
    const runtime = new FakeSessionRuntime(file, "foreground", "/work/project", { reopen: true })
    const drain = createInboxDrain({
      store,
      runtime,
      durableId: "foreground",
      sessionPath: () => file,
      wakeGated: () => store.woken.gated({ durable_id: "foreground" }),
    })
    try {
      await drain.drain({ reason: "inbox" })
    } finally {
      drain.stop()
    }
    expect(runtime.enqueueCount(queued.delivery_id)).toBe(1)
    expect(await carrier.wake("foreground")).toEqual({ kind: "nothing_queued" })
    expect(sent(fake, "open_session")).toEqual([])
    expect(await store.woken.list()).toEqual([])
  })

  test.each([
    ["no holder record exists", (file: string) => file],
    ["another process holds the session", (file: string) => writeHolderRecord(file, "s1", { pid: process.pid + 1 })],
    ["a host holds the session", (file: string) => writeHolderRecord(file, "s1", { hostInstance: "generation-1" })],
  ])(
    "#given this process claims the foreground session but %s #when it is woken #then the normal open proceeds",
    async (_label, write) => {
      const { fake, carrier, path } = await setup({ foregroundHolder: (durableId) => durableId === "s1" })
      const file = path("s1")
      write(file)
      expect(await carrier.wake("s1")).toMatchObject({ kind: "open" })
      expect(sent(fake, "open_session")).toHaveLength(1)
    },
  )

  test("#given a session that ended cleanly #when it is woken and found finished #then the gate is lifted, the engine's wake is sent, and a quiet release ends the row", async () => {
    const { fake, store, carrier, path } = await setup()
    path("s1")

    expect(await carrier.wake("s1")).toMatchObject({ kind: "open" })
    expect(await store.woken.list()).toMatchObject([{ durable_id: "s1", state: "open" }])
    expect(sent(fake, "wake")).toHaveLength(1)
    const [open] = sent(fake, "open_session")
    expect(Object.keys(open ?? {}).sort()).toEqual(["cwd", "id", "retain_on_disconnect", "sessionPath", "type"])

    expect(await carrier.evaluate("s1")).toEqual({ kind: "released" })
    const [release] = sent(fake, "release_session")
    expect(release).toMatchObject({ reason: "takeover" })
    expect(release).not.toHaveProperty("interrupt")
    expect(release).not.toHaveProperty("force")
    expect(sent(fake, "detach_connection")).toHaveLength(1)
    expect(await store.woken.list()).toEqual([])
  })

  test("#given rows queued for a session that was then closed on request #when it is woken #then nothing opens, the rows are refused target_closed, and a send after the close is refused target_retired without opening it", async () => {
    const { fake, h, store, carrier, path, intakeRow } = await setup({
      remoteWake: () => true,
      admitIntake: async () => "admitted",
    })
    const file = path("s1")
    await intakeRow("s1", "d-before")
    h.clock.now += 60_000
    recordUnloadEffect(file, "s1", h.clock.now, "done")
    h.clock.now += 60_000

    expect(await carrier.wake("s1")).toEqual({ kind: "retired" })
    expect(sent(fake, "open_session")).toEqual([])
    expect((await store.list({ target_durable_id: "s1" })).map((row) => [row.state, row.reason])).toEqual([
      ["refused", "target_closed"],
      ["refused", "target_closed"],
    ])

    // 2026-11-27: a delivery after the close woke a retired session for a headless turn. A close retires it for good.
    await intakeRow("s1", "d-after")
    expect(await carrier.wake("s1")).toEqual({ kind: "retired" })
    expect(sent(fake, "open_session")).toEqual([])
    expect((await store.list({ target_durable_id: "s1" })).map((row) => [row.state, row.reason]).sort()).toEqual([
      ["refused", "target_closed"],
      ["refused", "target_closed"],
      ["refused", "target_retired"],
    ])
  })

  test("#given rows queued before a close on request that another path settles first #when it is woken #then the rows it lost are not counted queued and nothing opens (#14273 follow-up)", async () => {
    // The other path (a sender's admission sweep) refuses each row just before the close settles it, so the close's own
    // refusal loses the race and answers false: the row is no longer queued and must not open the closed session.
    const { fake, h, store, carrier, path, intakeRow } = await setup({
      remoteWake: () => true,
      admitIntake: async () => "admitted",
      storeWrap: (inner) => ({
        ...inner,
        refuseQueued: async (request) => {
          if (request.reason === "target_closed")
            await inner.refuseQueued({ ...request, reason: "sender_not_admitted" })
          return await inner.refuseQueued(request)
        },
      }),
    })
    const file = path("s1")
    await intakeRow("s1", "d-before")
    h.clock.now += 60_000
    recordUnloadEffect(file, "s1", h.clock.now, "done")
    h.clock.now += 60_000

    expect(await carrier.wake("s1")).toEqual({ kind: "retired" })
    expect(sent(fake, "open_session")).toEqual([])
    expect((await store.list({ target_durable_id: "s1" })).map((row) => [row.state, row.reason])).toEqual([
      ["refused", "sender_not_admitted"],
      ["refused", "sender_not_admitted"],
    ])
  })

  test("#given a streaming turn #when the carrier looks #then it sends no release and keeps the row, and releases once the turn settled", async () => {
    const { fake, store, carrier, path } = await setup()
    fake.setSnapshot(path("s1"), FINISHED)
    await carrier.wake("s1")
    fake.setSnapshot(path("s1"), STREAMING)
    expect(await carrier.evaluate("s1")).toEqual({ kind: "kept", reason: "working" })
    expect(sent(fake, "release_session")).toEqual([])
    expect(await store.woken.list()).toHaveLength(1)

    fake.setSnapshot(path("s1"), FINISHED)
    expect(await carrier.evaluate("s1")).toEqual({ kind: "released" })
  })

  // Hardening (#13709): a wake admitted while the engine is still restoring the session sits queued; the session reads
  // finished, the release is refused for that delivery, and an interrupt retry would park it for a person's turn. This
  // race was not the cause of the stalled two-device cold wake (6e), which an operator drain stop caused (#13716).
  test("#given a finished-looking session with a queued delivery #when the release is refused for it #then the carrier keeps the session without an interrupt, and releases once the delivery ran", async () => {
    const { fake, store, carrier, path } = await setup()
    fake.setSnapshot(path("s1"), FINISHED)
    await carrier.wake("s1")
    fake.session(path("s1")).heldDeliveries = ["d-queued"]
    expect(await carrier.evaluate("s1")).toEqual({ kind: "kept", reason: "working" })
    expect(sent(fake, "release_session").filter((frame) => frame.interrupt === true)).toEqual([])
    expect(await store.woken.list()).toHaveLength(1)

    fake.session(path("s1")).heldDeliveries = []
    expect(await carrier.evaluate("s1")).toEqual({ kind: "released" })
  })

  // #13709 review M1: the keep is bounded; a delivery still refused after the grace is held, and the interrupt drops it.
  test("#given a queued delivery that never runs #when the release is still refused after 2 minutes #then the carrier releases with interrupt and the row ends", async () => {
    const { h, fake, store, carrier, path } = await setup()
    fake.setSnapshot(path("s1"), FINISHED)
    await carrier.wake("s1")
    fake.session(path("s1")).heldDeliveries = ["d-stuck"]
    expect(await carrier.evaluate("s1")).toEqual({ kind: "kept", reason: "working" })
    h.clock.now += 2 * 60_000 - 1
    expect(await carrier.evaluate("s1")).toEqual({ kind: "kept", reason: "working" })
    expect(sent(fake, "release_session").filter((frame) => frame.interrupt === true)).toEqual([])
    h.clock.now += 1
    expect(await carrier.evaluate("s1")).toEqual({ kind: "released" })
    expect(sent(fake, "release_session").at(-1)).toMatchObject({ reason: "takeover", interrupt: true })
    expect(await store.woken.list()).toEqual([])
  })

  // #13709 review M1: the grace counts from the latest refusal streak; a session that worked in between gets it again.
  test("#given a delivery refused, then a working session, then a new refusal #when 2 minutes pass from the first refusal #then the carrier still keeps it without an interrupt", async () => {
    const { h, fake, carrier, path } = await setup()
    fake.setSnapshot(path("s1"), FINISHED)
    await carrier.wake("s1")
    fake.session(path("s1")).heldDeliveries = ["d-1"]
    expect(await carrier.evaluate("s1")).toEqual({ kind: "kept", reason: "working" })
    h.clock.now += 90_000
    fake.setSnapshot(path("s1"), STREAMING)
    expect(await carrier.evaluate("s1")).toEqual({ kind: "kept", reason: "working" })
    fake.setSnapshot(path("s1"), FINISHED)
    expect(await carrier.evaluate("s1")).toEqual({ kind: "kept", reason: "working" })
    h.clock.now += 60_000
    expect(await carrier.evaluate("s1")).toEqual({ kind: "kept", reason: "working" })
    expect(sent(fake, "release_session").filter((frame) => frame.interrupt === true)).toEqual([])
  })

  test("#given background work the engine would not refuse #when the carrier looks #then it never sends the release", async () => {
    const { fake, carrier, path } = await setup()
    path("s1")
    await carrier.wake("s1")
    fake.setSnapshot(path("s1"), BACKGROUND)
    expect(await carrier.evaluate("s1")).toEqual({ kind: "kept", reason: "working" })
    expect(sent(fake, "release_session")).toEqual([])
  })

  test("#given a session whose only wait is stalled #when the carrier looks #then it counts as finished and is released", async () => {
    const { fake, carrier, path } = await setup()
    path("s1")
    await carrier.wake("s1")
    fake.setSnapshot(path("s1"), STALLED)
    expect(await carrier.evaluate("s1")).toEqual({ kind: "released" })
  })

  test("#given a person's client attached meanwhile #when the carrier looks #then it hands the session over: own attachment released, row gone, wake count reset", async () => {
    const { fake, store, carrier, path } = await setup({ wakeLimit: 5 })
    path("s1")
    await carrier.wake("s1")
    expect(await store.woken.wakeCount({ durable_id: "s1" })).toBe(1)
    fake.session(path("s1")).others = 1
    expect(await carrier.evaluate("s1")).toEqual({ kind: "handed_over" })
    expect(sent(fake, "release_attachment")).toHaveLength(1)
    expect(await store.woken.list()).toEqual([])
    expect(await store.woken.wakeCount({ durable_id: "s1" })).toBe(0)
  })

  test("#given a host that answers the release as an unknown command #when the carrier closes #then the close failed, the row ends and the session is left to the host", async () => {
    const { store, carrier, path } = await setup({ releaseUnknown: true })
    path("s1")
    await carrier.wake("s1")
    expect(await carrier.evaluate("s1")).toEqual({ kind: "close_failed", code: "unknown_command" })
    expect(await store.woken.list()).toEqual([])
  })

  test("#given a lifecycle event on the carrier's connection #when the session settles #then the carrier looks again by itself", async () => {
    const { fake, store, carrier, next, path } = await setup()
    fake.setSnapshot(path("s1"), STREAMING)
    await carrier.wake("s1")
    const released = next(
      (event) => event.kind === "evaluated" && event.outcome.kind === "released",
      "the carrier to release after a lifecycle event",
    )
    fake.setSnapshot(path("s1"), FINISHED)
    fake.emitLifecycle(path("s1"))
    await released
    expect(await store.woken.list()).toEqual([])
  })
})

// #15279: which engine human wait keeps a queued delivery from the session. The engine's HumanWait kind is a closed union
// (senpi session-lifecycle-types.ts): a person's approval or interrupted run (a person's Stop the engine holds admissions
// under) blocks, and so does a question while its prompt is open; the engine's own goal waits, a stalled turn and a turn
// that ended asking its owner (a question wait with no prompt, relay#1554) do not (a delivery is the input that ends
// them); a kind this table does not know blocks (fail closed).
const humanWait = (...kinds: readonly string[]) => ({
  ...STALLED,
  lifecycle: {
    state: "waiting_human",
    waitingOn: { children: 0, background: [], human: kinds.map((kind) => ({ kind })) },
  },
})

describe("which engine waits keep a queued delivery from the session (#15279)", () => {
  test.each([
    ["goal_paused", "open"],
    ["goal_blocked", "open"],
    ["stalled", "open"],
    ["question", "open"],
    ["approval", "waiting"],
    ["interrupted_run", "waiting"],
    ["a_kind_the_engine_adds_later", "waiting"],
  ] as const)(
    "#given the only human wait is %s, no dialog #when a queued row wakes it #then the carrier answers %s",
    async (kind, expected) => {
      const { fake, store, carrier, path } = await setup()
      fake.setSnapshot(path("s1"), humanWait(kind))

      expect(await carrier.wake("s1")).toMatchObject({ kind: expected })
      expect(sent(fake, "wake")).toHaveLength(expected === "open" ? 1 : 0)
      // The carrier records the wait it declined for, so the sender's answer can name it; a drained session records none.
      expect(await store.sessionWait.read({ durable_id: "s1" })).toEqual(
        expected === "open" ? null : expect.objectContaining({ wait: "waiting", hold_kinds: [kind] }),
      )
    },
  )

  test("#given a goal wait beside a person's question #when a queued row wakes it #then the question blocks and only it is recorded", async () => {
    const { fake, store, carrier, path } = await setup()
    fake.setSnapshot(path("s1"), {
      ...humanWait("goal_paused", "question"),
      pendingQuestions: [{ method: "question", requestId: "q-1" }],
    })
    expect(await carrier.wake("s1")).toMatchObject({ kind: "waiting" })
    expect(await store.sessionWait.read({ durable_id: "s1" })).toMatchObject({ hold_kinds: ["question"] })
  })

  test("#given a goal-paused session #when two rows arrive one after the other #then each is woken for, the second after the first's turn parked it again", async () => {
    const { fake, carrier, path, intakeRow } = await setup({
      remoteWake: () => true,
      admitIntake: async () => "admitted",
    })
    const file = path("s1")
    fake.setSnapshot(file, humanWait("goal_paused", "stalled"))
    await intakeRow("s1", "d-first")
    expect(await carrier.wake("s1")).toMatchObject({ kind: "open" })
    expect(await carrier.evaluate("s1")).toEqual({ kind: "released" })

    fake.setSnapshot(file, humanWait("goal_paused", "stalled"))
    await intakeRow("s1", "d-second")
    expect(await carrier.wake("s1")).toMatchObject({ kind: "open" })
    expect(sent(fake, "wake")).toHaveLength(2)
  })
})

describe("waiting for a person (A3.2.6)", () => {
  test("#given an approval that arose after admission #when 30 minutes pass with only the carrier attached #then the state is read again and close_session ends it", async () => {
    const { h, fake, store, carrier, path } = await setup()
    path("s1")
    await carrier.wake("s1")
    fake.setSnapshot(path("s1"), PARKED_APPROVAL)
    expect(await carrier.evaluate("s1")).toEqual({ kind: "waiting", since: h.clock.now })
    h.clock.now += 30 * 60_000 - 1
    expect(await carrier.evaluate("s1")).toMatchObject({ kind: "waiting" })
    expect(sent(fake, "close_session")).toEqual([])
    h.clock.now += 1
    expect(await carrier.evaluate("s1")).toEqual({ kind: "closed_waiting" })
    expect(sent(fake, "close_session")).toHaveLength(1)
    // #15290: the closed session's queued row is woken for again once the person's wait clears.
    expect(await store.woken.list()).toMatchObject([{ durable_id: "s1", state: "requested" }])
    expect(await store.sessionWait.read({ durable_id: "s1" })).toMatchObject({ wait: "waiting" })
  })

  test("#given a wait that ended before 30 minutes #when the carrier reads no wait #then the first-seen time is cleared", async () => {
    const { h, fake, store, carrier, path } = await setup()
    path("s1")
    await carrier.wake("s1")
    fake.setSnapshot(path("s1"), PARKED_APPROVAL)
    await carrier.evaluate("s1")
    fake.setSnapshot(path("s1"), STREAMING)
    await carrier.evaluate("s1")
    expect((await store.woken.list())[0]?.first_waiting_at).toBeNull()
    h.clock.now += 31 * 60_000
    fake.setSnapshot(path("s1"), PARKED_APPROVAL)
    expect(await carrier.evaluate("s1")).toMatchObject({ kind: "waiting", since: h.clock.now })
  })

  // #15290: the row stays requested, so the carrier's sweep wakes the session once the person's wait clears; nothing else
  // (no sweep over woken rows, no new intake, no restart) would ever wake it for the rows already queued.
  test("#given a question its owner left unanswered #when the wake opens it #then nothing is lifted, the wait state is stored, and the row stays requested without ending the question", async () => {
    const { fake, store, carrier, path } = await setup()
    fake.setSnapshot(path("s1"), PARKED_APPROVAL)
    expect(await carrier.wake("s1")).toEqual({ kind: "waiting" })
    expect(sent(fake, "wake")).toEqual([])
    expect(sent(fake, "close_session")).toEqual([])
    expect(await store.sessionWait.read({ durable_id: "s1" })).toMatchObject({ wait: "waiting" })
    expect(await store.woken.list()).toMatchObject([{ durable_id: "s1", state: "requested", attempts: 0 }])
  })

  test("#given a session skipped for a person's wait with a queued row #when the person answers and the session goes idle #then the sweep wakes it with no new intake and no restart (#15290)", async () => {
    const { h, fake, store, carrier, path } = await setup()
    const file = path("s1")
    fake.setSnapshot(file, PARKED_APPROVAL)
    expect(await carrier.wake("s1")).toEqual({ kind: "waiting" })
    const opens = sent(fake, "open_session").length

    // Still waiting and the session file unchanged: the re-check opens nothing.
    h.clock.now += 10 * 60_000
    await carrier.sweep()
    expect(sent(fake, "open_session")).toHaveLength(opens)
    expect(await store.woken.list()).toMatchObject([{ durable_id: "s1", state: "requested" }])

    // The person answers: the answer lands in the session file and the session goes idle.
    appendFileSync(file, `${JSON.stringify({ type: "custom", customType: "answer" })}\n`)
    fake.setSnapshot(file, FINISHED)
    h.clock.now += 10 * 60_000
    await carrier.sweep()
    expect(sent(fake, "wake")).toHaveLength(1)
    expect(await store.woken.list()).toMatchObject([{ durable_id: "s1", state: "open" }])
    expect(await store.sessionWait.read({ durable_id: "s1" })).toBeNull()
  })

  test("#given a question tool still open #when a row from another device wakes the session #then it waits for the person and no wake is sent", async () => {
    const { fake, store, carrier, file, intakeRow } = await setup({
      remoteWake: () => true,
      admitIntake: async () => "admitted",
    })
    fake.setSnapshot(file("t"), OPEN_QUESTION)
    await intakeRow("t", "d-remote")
    expect(await carrier.wake("t")).toEqual({ kind: "waiting" })
    expect(sent(fake, "wake")).toEqual([])
    expect(await store.sessionWait.read({ durable_id: "t" })).toMatchObject({ wait: "waiting" })
  })

  // #15171: a turn that ended asking its owner a question opens no prompt; the engine starts a turn for a peer's
  // message there, so the carrier must send the wake that runs the drain, or the row waits for a turn nothing starts.
  test("#given a session whose last turn ended asking its owner a question #when a row from another device wakes it #then the engine's wake is sent and no person's wait is stored", async () => {
    const { fake, store, carrier, file, intakeRow } = await setup({
      remoteWake: () => true,
      admitIntake: async () => "admitted",
    })
    fake.setSnapshot(file("t"), ASKED_AT_TURN_END)
    await intakeRow("t", "d-remote")
    expect(await carrier.wake("t")).toMatchObject({ kind: "open" })
    expect(sent(fake, "wake")).toHaveLength(1)
    expect(await store.sessionWait.read({ durable_id: "t" })).toBeNull()
  })
})

describe("the held rule (A3.2.8)", () => {
  test("#given a Stop left on the session and nothing admitted #when it is woken #then the hold is stored, a quiet release ends it, and it is not woken again", async () => {
    const { fake, store, carrier, path } = await setup()
    fake.setSnapshot(path("s1"), STOPPED)
    expect(await carrier.wake("s1")).toEqual({ kind: "held" })
    expect(sent(fake, "wake")).toEqual([])
    expect(sent(fake, "release_session")).toMatchObject([{ reason: "takeover" }])
    expect(await store.sessionWait.read({ durable_id: "s1" })).toMatchObject({
      wait: "held",
      hold_kinds: ["session_hold"],
    })
    expect(await store.woken.list()).toEqual([])

    const opens = sent(fake, "open_session").length
    expect(await carrier.wake("s1")).toEqual({ kind: "held" })
    expect(sent(fake, "open_session")).toHaveLength(opens)
  })

  test("#given a held state whose file grew #when it is woken #then one new probe opens it and a released hold lets it run", async () => {
    const { fake, store, carrier, path } = await setup()
    fake.setSnapshot(path("s1"), STOPPED)
    await carrier.wake("s1")
    appendFileSync(path("s1"), `${JSON.stringify({ type: "custom", customType: "resume" })}\n`)
    fake.setSnapshot(path("s1"), FINISHED)
    expect(await carrier.wake("s1")).toMatchObject({ kind: "open" })
    expect(await store.sessionWait.read({ durable_id: "s1" })).toBeNull()
  })

  test("#given a hold that appears after the lift with a delivery held as a notice #when the carrier looks #then it releases with interrupt and the row ends", async () => {
    const { fake, store, carrier, path } = await setup()
    path("s1")
    await carrier.wake("s1")
    fake.setSnapshot(path("s1"), STOPPED)
    fake.session(path("s1")).heldDeliveries = ["d-held"]
    expect(await carrier.evaluate("s1")).toEqual({ kind: "held" })
    expect(sent(fake, "release_session").at(-1)).toMatchObject({ reason: "takeover", interrupt: true })
    expect(await store.woken.list()).toEqual([])
  })

  test("#given a session a host restart stamped and still holds #when it is woken #then the carrier releases only its own attachment and deletes the row", async () => {
    const { fake, store, carrier, path } = await setup()
    fake.setSnapshot(path("s1"), HOST_STAMPED)
    fake.session(path("s1")).others = 1
    expect(await carrier.wake("s1")).toEqual({ kind: "held" })
    expect(sent(fake, "release_attachment")).toHaveLength(1)
    expect(sent(fake, "close_session")).toEqual([])
    expect(await store.woken.list()).toEqual([])
  })

  test("#given four held sessions woken in turn #when a fifth is woken #then it still opens: a held session holds no place", async () => {
    const { fake, carrier, path } = await setup()
    for (const id of ["a", "b", "c", "d"]) {
      fake.setSnapshot(path(id), STOPPED)
      expect(await carrier.wake(id)).toEqual({ kind: "held" })
    }
    path("e")
    expect(await carrier.wake("e")).toMatchObject({ kind: "open" })
  })
})

describe("the lease (A3.1.3)", () => {
  test("#given a row another carrier took over after the lease ran out #when the first carrier looks #then it only releases its own attachment", async () => {
    const { h, fake, store, carrier, path } = await setup()
    path("s1")
    await carrier.wake("s1")
    h.clock.now += WAKE_LEASE_MS + 1
    expect(await h.store().woken.takeOver({ durable_id: "s1" })).toMatchObject({ kind: "taken_over" })
    expect(await carrier.evaluate("s1")).toEqual({ kind: "lost_lease" })
    expect(sent(fake, "release_attachment")).toHaveLength(1)
    expect(sent(fake, "release_session")).toEqual([])
    expect(await store.woken.list()).toMatchObject([{ generation: 2 }])
  })

  test("#given a carrier that died after the open #when another carrier sweeps past the lease #then it takes the row over and ends the finished session", async () => {
    const { h, fake, store, carrier, path } = await setup()
    path("s1")
    await carrier.wake("s1")
    await carrier.stop()
    h.clock.now += WAKE_LEASE_MS + 1
    const successor = createCarrier({
      store: h.store(),
      sessionsDirectory: join(h.agentDir, "sessions"),
      ensureHost: async () => undefined,
      connect: () => connectCarrierHost({ socket: fake.socketPath, keyRoot: () => h.agentDir }),
      sameDevice: () => true,
      schedule: () => () => undefined,
    })
    carriers.push(successor)
    await successor.sweep()
    expect(await store.woken.list()).toEqual([])
    expect(sent(fake, "release_session")).toHaveLength(1)
  })

  // The #13455 delta review's MEDIUM: the sweep a carrier runs AT ITS START takes over rows a dead process left,
  // with no wake of its own and no hand-called sweep; the timer still arms only while the table holds a row.
  test("#given a table holding a row whose lease ran out #when a successor carrier starts with no wake of its own #then it takes the row over at its start", async () => {
    const { h, fake, store, carrier, path } = await setup()
    path("s1")
    await carrier.wake("s1")
    await carrier.stop()
    h.clock.now += WAKE_LEASE_MS + 1
    let tookOver: () => void = () => undefined
    const settled = new Promise<void>((resolve, reject) => {
      tookOver = resolve
      const timer = setTimeout(
        () => reject(new Error("waited 5s for the successor to take the row over at its start")),
        5_000,
      )
      timer.unref?.()
      const original = tookOver
      tookOver = () => {
        clearTimeout(timer)
        original()
      }
    })
    const successor = createCarrier({
      store: h.store(),
      sessionsDirectory: join(h.agentDir, "sessions"),
      ensureHost: async () => undefined,
      connect: () => connectCarrierHost({ socket: fake.socketPath, keyRoot: () => h.agentDir }),
      sameDevice: () => true,
      schedule: () => () => undefined,
      onEvent: (event) => {
        if (event.kind === "evaluated" && event.durable_id === "s1") tookOver()
      },
    })
    carriers.push(successor)
    await settled
    expect(await store.woken.list()).toEqual([])
    expect(sent(fake, "release_session")).toHaveLength(1)
  })

  // The #13455 delta review's LOW: a sweep whose store read throws once still has work to tend, so the timer is
  // re-armed for the next tick instead of left disarmed while rows exist.
  test("#given a sweep whose store read throws once #when the timer fires #then the sweep is scheduled again for the next tick", async () => {
    let reads = 0
    const timers: (() => void)[] = []
    let secondArm: () => void = () => undefined
    const reArmed = new Promise<void>((resolve, reject) => {
      secondArm = resolve
      const timer = setTimeout(() => reject(new Error("waited 5s for the sweep to be scheduled again")), 5_000)
      timer.unref?.()
      const original = secondArm
      secondArm = () => {
        clearTimeout(timer)
        original()
      }
    })
    const { carrier, path } = await setup({
      storeWrap: (real) => ({
        ...real,
        woken: {
          ...real.woken,
          list: async () => {
            reads += 1
            if (reads === 2) throw new Error("the store read failed once")
            return await real.woken.list()
          },
        },
      }),
      schedule: (run) => {
        timers.push(run)
        if (timers.length === 2) secondArm()
        return () => undefined
      },
    })
    path("t")
    expect(await carrier.wake("t")).toMatchObject({ kind: "open" })
    expect(timers).toHaveLength(1)
    timers[0]?.()
    await reArmed
    expect(timers).toHaveLength(2)
    await carrier.stop()
  })

  test("#given a requested wake whose store start throws #when the sweep tends it #then the failure reaches onError instead of being dropped, and the next sweep opens and wakes the session", async () => {
    let starts = 0
    const errors: string[] = []
    const { fake, carrier, path } = await setup({
      storeWrap: (real) => ({
        ...real,
        woken: {
          ...real.woken,
          start: async (request) => {
            starts += 1
            if (starts <= 2) throw new Error(`the store write failed (${starts})`)
            return await real.woken.start(request)
          },
        },
      }),
      onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
    })
    path("t")
    await expect(carrier.wake("t")).rejects.toThrow("the store write failed (1)")

    await carrier.sweep()
    expect(errors).toEqual(["the store write failed (2)"])
    expect(sent(fake, "wake")).toHaveLength(0)

    await carrier.sweep()
    expect(sent(fake, "wake")).toHaveLength(1)
    expect(errors).toHaveLength(1)
  })

  // Review of #13220 (MEDIUM): a successor must reopen the session in the session's own directory, never its own, or an
  // unattended woken turn runs its tools outside the project.
  test("#given a carrier that died after the open #when its successor takes the row over #then the successor opens the session in the session's own working directory", async () => {
    const { h, fake, carrier, path } = await setup()
    path("s1")
    await carrier.wake("s1")
    await carrier.stop()
    h.clock.now += WAKE_LEASE_MS + 1
    await successorOf(h, fake).sweep()
    expect(sent(fake, "open_session").map((frame) => frame.cwd)).toEqual(["/work/project", "/work/project"])
  })

  test.each([
    ["gone", (sessions: string, file: string) => rmSync(file)],
    ["ambiguous", (sessions: string) => writeSessionFile(sessions, "s1", {}, "--other-project--")],
  ] as const)(
    "#given a carrier that died after the open #when the session is %s at the takeover #then the row ends and nothing is opened",
    async (_case, change) => {
      const { h, fake, store, sessions, carrier, path } = await setup()
      const file = path("s1")
      await carrier.wake("s1")
      await carrier.stop()
      change(sessions, file)
      h.clock.now += WAKE_LEASE_MS + 1
      await successorOf(h, fake).sweep()
      expect(await store.woken.list()).toEqual([])
      expect(sent(fake, "open_session")).toHaveLength(1)
    },
  )
})

// Review of #13220 at 9351a872b6, LOW: the classifier is closed. A header it cannot read (here a header-only file with
// no trailing newline, which the disk lookup accepts while the classifier sees no header) and a `kind` value this build
// does not know are their own answer, never `interactive`, so neither a wake nor a takeover opens such a session.
const UNCLASSIFIABLE = [
  [
    "a header the classifier cannot read",
    (file: string) =>
      writeFileSync(
        file,
        JSON.stringify({
          type: "session",
          version: 3,
          id: "s1",
          timestamp: "2026-11-12T00:00:00.000Z",
          cwd: "/work/project",
        }),
      ),
  ],
  [
    "an unrecognised kind",
    (file: string) =>
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-11-12T00:00:00.000Z", cwd: "/work/project", kind: "robot" })}\n`,
      ),
  ],
] as const

describe("the session-kind classifier is closed", () => {
  test.each(UNCLASSIFIABLE)(
    "#given %s #when the session is woken #then it is refused not_wakeable as unknown and nothing opens",
    async (_case, rewrite) => {
      const { fake, carrier, path } = await setup()
      rewrite(path("s1"))
      expect(await carrier.wake("s1")).toEqual({ kind: "not_wakeable", session_kind: "unknown" })
      expect(sent(fake, "open_session")).toEqual([])
    },
  )

  test.each(UNCLASSIFIABLE)(
    "#given a carrier that died after the open #when the session file now carries %s at the takeover #then the row ends and nothing is opened",
    async (_case, rewrite) => {
      const { h, fake, store, carrier, path } = await setup()
      const file = path("s1")
      await carrier.wake("s1")
      await carrier.stop()
      rewrite(file)
      h.clock.now += WAKE_LEASE_MS + 1
      await successorOf(h, fake).sweep()
      expect(await store.woken.list()).toEqual([])
      expect(sent(fake, "open_session")).toHaveLength(1)
    },
  )
})

// Delta review of #13220 at da331c654d, LOW 3: a takeover reopens only a session a wake would open. A header that now
// names a child or a worker is refused there as `not_wakeable`, so the takeover ends the row and opens nothing.
describe("the takeover refuses a session a wake would refuse", () => {
  test.each([
    ["child", { spawnedBy: { session_id: "parent-s" } }],
    ["worker", { kind: "worker" }],
  ] as const)(
    "#given a carrier that died after the open #when the session file now names a %s at the takeover #then the row ends and nothing is opened",
    async (_kind, header) => {
      const { h, fake, store, sessions, carrier, path } = await setup()
      path("s1")
      await carrier.wake("s1")
      await carrier.stop()
      writeSessionFile(sessions, "s1", header)
      h.clock.now += WAKE_LEASE_MS + 1
      await successorOf(h, fake).sweep()
      expect(await store.woken.list()).toEqual([])
      expect(sent(fake, "open_session")).toHaveLength(1)
    },
  )
})

// Delta review of #13220 at da331c654d, LOW 2: a wake that finds nothing queued ends only a record that is still
// `requested`. Another carrier's record that is being opened or is open is left alone and the wake answers busy, so
// that carrier keeps its lease and still closes the session it carries.
describe("a wake with nothing queued and another carrier's live record", () => {
  test("#given carrier A carrying an open session whose last row was settled #when carrier B is asked to wake it #then B answers busy, A's record and lease are untouched, and A still closes the session", async () => {
    const { h, fake, store, carrier, path } = await setup()
    path("s1")
    expect(await carrier.wake("s1")).toMatchObject({ kind: "open" })
    const before = await store.woken.list()
    for (const row of await store.list({ target_durable_id: "s1" }))
      await store.refuseQueued({ now: store.now(), delivery_id: row.delivery_id, reason: "sender_not_admitted" })
    expect(await successorOf(h, fake).wake("s1")).toEqual({ kind: "busy", code: "wake_in_progress" })
    expect(await store.woken.list()).toEqual(before)
    expect(await carrier.evaluate("s1")).toEqual({ kind: "released" })
    expect(sent(fake, "release_session")).toHaveLength(1)
  })
})

async function claimantIdentity(pid: number): Promise<ProcessIdentity> {
  return { pid, process_start_time: await processStartTime(pid), instance_id: randomUUID(), runtime_instance: null }
}

async function exitedClaimant(): Promise<ProcessIdentity> {
  const child = Bun.spawn(["cat"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" })
  const identity = await claimantIdentity(child.pid)
  child.stdin.end()
  await child.exited
  return identity
}

// #15674: a host that took a same-device row and then exited leaves the row claimed by a process that is gone. Only the
// session's own drain lets such a claim go, and that drain runs only once something opens the session.
describe("a row whose claimant is gone", () => {
  const claimedBy = async (setupResult: Setup, claimant: ProcessIdentity): Promise<string> => {
    setupResult.path("s1")
    await setupResult.carrier.sweep()
    const [row] = await setupResult.store.list({ target_durable_id: "s1" })
    if (row === undefined) throw new Error("no row was queued for s1")
    const claimed = await setupResult.store.claim({
      now: setupResult.store.now(),
      delivery_id: row.delivery_id,
      self: claimant,
      lane: "start",
    })
    if (claimed.kind !== "claimed") throw new Error(`the claim answered ${claimed.kind}`)
    return row.delivery_id
  }

  test("#given a same-device row claimed by a host that has exited #when the session is woken #then the claim is let go, the session opens and the engine's wake is sent", async () => {
    const setupResult = await setup()
    const id = await claimedBy(setupResult, await exitedClaimant())

    expect(await setupResult.carrier.wake("s1")).toMatchObject({ kind: "open" })
    expect(
      (await setupResult.store.list({ target_durable_id: "s1" })).map((row) => [row.delivery_id, row.state]),
    ).toEqual([[id, "queued"]])
    expect(sent(setupResult.fake, "open_session")).toHaveLength(1)
    expect(sent(setupResult.fake, "wake")).toHaveLength(1)
  })

  test("#given a same-device row claimed by a host that has exited, past its TTL #when the session is woken #then the row is refused expired and nothing opens (#14558)", async () => {
    const setupResult = await setup()
    const id = await claimedBy(setupResult, await exitedClaimant())
    const [claimed] = await setupResult.store.list({ target_durable_id: "s1" })
    if (claimed === undefined) throw new Error("the row is gone")
    setupResult.h.clock.now = claimed.expires_at + 1

    expect(await setupResult.carrier.wake("s1")).toEqual({ kind: "nothing_queued" })
    expect(
      (await setupResult.store.list({ target_durable_id: "s1" })).map((row) => [
        row.delivery_id,
        row.state,
        row.reason,
      ]),
    ).toEqual([[id, "refused", "expired"]])
    expect(sent(setupResult.fake, "open_session")).toEqual([])
  })

  // #14558: nothing wakes the session, so only the carrier's own sweep can settle a claim its dead host left past the TTL.
  test("#given a row a host that exited holds past its TTL, and nothing wakes the session #when the carrier sweeps #then the row is refused expired and nothing opens (#14558)", async () => {
    const setupResult = await setup()
    const id = await claimedBy(setupResult, await exitedClaimant())
    const [claimed] = await setupResult.store.list({ target_durable_id: "s1" })
    if (claimed === undefined) throw new Error("the row is gone")
    setupResult.h.clock.now = claimed.expires_at + 1

    await setupResult.carrier.sweep()
    expect(
      (await setupResult.store.list({ target_durable_id: "s1" })).map((row) => [
        row.delivery_id,
        row.state,
        row.reason,
      ]),
    ).toEqual([[id, "refused", "expired"]])
    expect(sent(setupResult.fake, "open_session")).toEqual([])
  })

  test("#given a row a running host holds past its TTL #when the carrier sweeps #then the claim stays its own (#14558)", async () => {
    const setupResult = await setup()
    const id = await claimedBy(setupResult, await claimantIdentity(process.pid))
    const [claimed] = await setupResult.store.list({ target_durable_id: "s1" })
    if (claimed === undefined) throw new Error("the row is gone")
    setupResult.h.clock.now = claimed.expires_at + 1

    await setupResult.carrier.sweep()
    expect(
      (await setupResult.store.list({ target_durable_id: "s1" })).map((row) => [row.delivery_id, row.state]),
    ).toEqual([[id, "admitting"]])
  })

  test("#given a store whose only work is a claim a host that exited holds #when a carrier starts #then it arms its sweep timer, so the claim is settled without a wake (#14558)", async () => {
    const setupResult = await setup()
    await claimedBy(setupResult, await exitedClaimant())
    expect(await setupResult.store.woken.list()).toEqual([])
    let fired: () => void = () => undefined
    const armed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("waited 5s for the carrier to arm its sweep timer")), 5_000)
      timer.unref?.()
      fired = () => {
        clearTimeout(timer)
        resolve()
      }
    })
    const successor = createCarrier({
      store: setupResult.store,
      sessionsDirectory: setupResult.sessions,
      ensureHost: async () => undefined,
      connect: () => connectCarrierHost({ socket: setupResult.fake.socketPath, keyRoot: () => setupResult.h.agentDir }),
      sameDevice: () => true,
      schedule: () => {
        fired()
        return () => undefined
      },
    })
    carriers.push(successor)
    await armed
  })

  test("#given a same-device row claimed by a host that is still running #when the session is woken #then the claim stays its own and nothing opens", async () => {
    const setupResult = await setup()
    const id = await claimedBy(setupResult, await claimantIdentity(process.pid))

    expect(await setupResult.carrier.wake("s1")).toEqual({ kind: "nothing_queued" })
    expect(
      (await setupResult.store.list({ target_durable_id: "s1" })).map((row) => [row.delivery_id, row.state]),
    ).toEqual([[id, "admitting"]])
    expect(sent(setupResult.fake, "open_session")).toEqual([])
  })
})

// #15297: while a carrier opens a session its own drain admits nothing (A3.1.5), so a terminal that starts the session
// itself drains nothing during that window. When the open does not happen (the terminal holds the file, the open is
// deferred, a person's wait), the session's own drain must run again for its queued rows: the store re-publishes their
// inbox markers, which the session's inbox watch turns into a drain.
describe("a wake that does not open gives the session's own drain its rows back (#15297)", () => {
  test.each([
    ["held elsewhere", { success: false, error: "session_path_in_use", errorCode: "session_path_in_use" }, "busy"],
    ["deferred", { success: false, error: "host_stopping", errorCode: "host_stopping" }, "deferred"],
  ] as const)(
    "#given a queued row and an open refused (%s) #when the carrier's wake ends without opening #then the row's inbox marker is published again",
    async (_label, refusal, outcome) => {
      const { h, carrier, path } = await setup({ openRefusal: () => refusal })
      path("s1")
      await carrier.sweep()
      const inbox = join(h.agentDir, "gateway", "inbox", "s1")
      const [marker] = readdirSync(inbox)
      if (marker === undefined) throw new Error("the queued row has no inbox marker")
      const before = statSync(join(inbox, marker)).ino
      expect(await carrier.wake("s1")).toMatchObject({ kind: outcome })
      // A new file renamed over the marker: the rename the session's inbox watch turns into a drain.
      expect(statSync(join(inbox, marker)).ino).not.toBe(before)
    },
  )

  test("#given a queued row #when the carrier's wake opens the session #then its marker is left alone (the engine's wake runs the drain)", async () => {
    const { h, carrier, path } = await setup()
    path("s1")
    await carrier.sweep()
    const inbox = join(h.agentDir, "gateway", "inbox", "s1")
    const [marker] = readdirSync(inbox)
    if (marker === undefined) throw new Error("the queued row has no inbox marker")
    const before = statSync(join(inbox, marker)).ino
    expect(await carrier.wake("s1")).toMatchObject({ kind: "open" })
    expect(statSync(join(inbox, marker)).ino).toBe(before)
  })
})

// #13456's noted follow-up: the retry and lease-takeover paths re-check the sender's peer admission before any start,
// failing closed when the answer is unknown (the accept-time check of consumer.ts and the before-turn check of
// intake-admission.ts bracket them; nothing else did).
describe("the sender's admission at the retry and the takeover", () => {
  test("#given a remote row deferred by a failed open #when the sweep retries it and the sender's admission answers unknown #then nothing opens, and it opens once the sender is admitted", async () => {
    let refuse = true
    let admission: IntakeAdmission = "admitted"
    const { h, fake, store, carrier, file, intakeRow } = await setup({
      remoteWake: () => true,
      admitIntake: async () => admission,
      openRefusal: () => (refuse ? { success: false, error: "host_stopping", errorCode: "host_stopping" } : undefined),
    })
    file("t")
    await intakeRow("t", "d-remote")
    expect(await carrier.wake("t")).toMatchObject({ kind: "deferred" })
    expect(sent(fake, "open_session")).toHaveLength(1)
    refuse = false
    admission = "unknown"
    const [row] = await store.woken.list()
    h.clock.now = (row?.next_attempt_at ?? h.clock.now) + 1
    await carrier.sweep()
    expect(sent(fake, "open_session")).toHaveLength(1)
    expect(await store.woken.list()).toMatchObject([{ durable_id: "t", state: "requested" }])
    admission = "admitted"
    const [again] = await store.woken.list()
    h.clock.now = (again?.next_attempt_at ?? h.clock.now) + 1
    await carrier.sweep()
    expect(sent(fake, "open_session")).toHaveLength(2)
    expect(sent(fake, "wake")).toHaveLength(1)
  })

  test("#given a carrier that died after opening for a remote row #when its successor sweeps past the lease and the sender's admission answers unknown #then nothing is reopened and the row ends, and a later admitted row opens again", async () => {
    let admission: IntakeAdmission = "admitted"
    const { h, fake, carrier, file, intakeRow, store } = await setup({
      remoteWake: () => true,
      admitIntake: async () => admission,
    })
    file("t")
    await intakeRow("t", "d-remote")
    expect(await carrier.wake("t")).toMatchObject({ kind: "open" })
    await carrier.stop()
    admission = "refused"
    h.clock.now += WAKE_LEASE_MS + 1
    await successorOf(h, fake, { remoteWake: () => true, admitIntake: async () => admission }).sweep()
    expect(sent(fake, "open_session")).toHaveLength(1)
    expect(await store.woken.list()).toEqual([])
    admission = "admitted"
    const successor = successorOf(h, fake, { remoteWake: () => true, admitIntake: async () => admission })
    expect(await successor.wake("t")).toMatchObject({ kind: "open" })
    expect(sent(fake, "open_session")).toHaveLength(2)
  })
})

// Review of #13220 (LOW) and A7.2.3 (A7R-10), one rule: a carrier opens a session only when the session holds a
// queued row whose own switch allows the open. A same-device row reads `session_wake.same_device` at the open; a row
// from another device reads the wake the consumer was told on its own connection.
describe("the switches at the open (A7.2.3)", () => {
  test("#given a same-device wake requested while the switch was on and then deferred #when the switch is off at the sweep #then nothing opens, and with the switch on again it opens", async () => {
    let on = true
    let refuse = true
    const { h, fake, store, carrier, path } = await setup({
      sameDevice: () => on,
      openRefusal: () => (refuse ? { success: false, error: "host_stopping", errorCode: "host_stopping" } : undefined),
    })
    path("t")
    expect(await carrier.wake("t")).toMatchObject({ kind: "deferred" })
    refuse = false
    on = false
    const [row] = await store.woken.list()
    h.clock.now = (row?.next_attempt_at ?? h.clock.now) + 1
    await carrier.sweep()
    expect(sent(fake, "open_session")).toHaveLength(1)
    expect(await store.woken.list()).toMatchObject([{ durable_id: "t", state: "requested" }])
    on = true
    await carrier.sweep()
    expect(sent(fake, "open_session")).toHaveLength(2)
    expect(sent(fake, "wake")).toHaveLength(1)
  })

  test.each([
    [false, false, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
  ])(
    "#given a session holding a row of each kind #when the wake is told %p and the same-device switch is %p #then an open happens: %p",
    async (wake, same, opens) => {
      const { fake, carrier, path, intakeRow } = await setup({ sameDevice: () => same, remoteWake: () => wake })
      path("t")
      await intakeRow("t", "d-remote")
      expect(await carrier.wake("t")).toMatchObject(opens ? { kind: "open" } : { kind: "switched_off" })
      expect(sent(fake, "open_session")).toHaveLength(opens ? 1 : 0)
    },
  )

  test("#given a session whose only row is from another device #when the consumer was told off #then nothing opens, the row stays queued, and it opens when the consumer is told on", async () => {
    let wake = false
    const { fake, store, carrier, intakeRow } = await setup({ sameDevice: () => false, remoteWake: () => wake })
    await intakeRow("t", "d-remote")
    expect(await carrier.wake("t")).toEqual({ kind: "switched_off" })
    expect(await store.list({ target_durable_id: "t" })).toMatchObject([{ state: "queued" }])
    expect(await store.woken.list()).toMatchObject([{ durable_id: "t", state: "requested" }])
    wake = true
    await carrier.sweep()
    expect(sent(fake, "open_session")).toHaveLength(1)
  })

  test("#given a wake that is told off while the session is being opened #when the open finishes #then the session is not killed and the row is carried", async () => {
    let wake = true
    const { fake, carrier, path, intakeRow } = await setup({
      sameDevice: () => false,
      remoteWake: () => wake,
      openRefusal: () => {
        wake = false
        return undefined
      },
    })
    path("t")
    await intakeRow("t", "d-remote")
    expect(await carrier.wake("t")).toMatchObject({ kind: "open" })
    expect(sent(fake, "wake")).toHaveLength(1)
  })

  test("#given a session with no queued row #when the sweep finds its requested record #then nothing opens and the record ends", async () => {
    const { fake, store, carrier, file } = await setup()
    const session = file("t")
    await store.woken.request({ durable_id: "t", session_file: session })
    await carrier.sweep()
    expect(sent(fake, "open_session")).toEqual([])
    expect(await store.woken.list()).toEqual([])
  })
})

function successorOf(
  h: GatewayHarness,
  fake: FakeEngineHost,
  options: {
    readonly sameDevice?: () => boolean
    readonly remoteWake?: () => boolean
    readonly admitIntake?: (device: string) => Promise<IntakeAdmission>
  } = {},
): Carrier {
  const successor = createCarrier({
    store: h.store(),
    sessionsDirectory: join(h.agentDir, "sessions"),
    ensureHost: async () => undefined,
    connect: () => connectCarrierHost({ socket: fake.socketPath, keyRoot: () => h.agentDir }),
    sameDevice: options.sameDevice ?? (() => true),
    ...(options.remoteWake === undefined ? {} : { remoteWake: options.remoteWake }),
    ...(options.admitIntake === undefined ? {} : { admitIntake: options.admitIntake }),
    schedule: () => () => undefined,
  })
  carriers.push(successor)
  return successor
}

describe("the bound on woken turns (A3.5.3)", () => {
  test("#given the default setting #when a session is woken many times #then nothing is refused", async () => {
    const { carrier, path } = await setup()
    path("s1")
    for (let round = 0; round < 6; round++) {
      expect(await carrier.wake("s1")).toMatchObject({ kind: "open" })
      expect(await carrier.evaluate("s1")).toEqual({ kind: "released" })
    }
  })

  test("#given the setting at 2 #when the third consecutive wake comes #then it is refused with the typed outcome and nothing opens", async () => {
    const { fake, carrier, path } = await setup({ wakeLimit: 2 })
    path("s1")
    for (let round = 0; round < 2; round++) {
      await carrier.wake("s1")
      await carrier.evaluate("s1")
    }
    const opens = sent(fake, "open_session").length
    expect(await carrier.wake("s1")).toEqual({ kind: "wake_limit_reached" })
    expect(sent(fake, "open_session")).toHaveLength(opens)
  })

  test("#given the setting at 2 #when a person's input moved the session's input revision between wakes #then the count starts again", async () => {
    const { fake, carrier, path } = await setup({ wakeLimit: 2 })
    path("s1")
    await carrier.wake("s1")
    await carrier.evaluate("s1")
    fake.setSnapshot(path("s1"), { ...FINISHED, lifecycle: { ...FINISHED.lifecycle, humanInputRevision: 7 } })
    await carrier.wake("s1")
    await carrier.evaluate("s1")
    expect(await carrier.wake("s1")).toMatchObject({ kind: "open" })
    await carrier.evaluate("s1")
    expect(await carrier.wake("s1")).toEqual({ kind: "wake_limit_reached" })
  })
})

const GIB = 1024 ** 3

describe("the carrier admits wakes on measured host memory, never on a count", () => {
  test("#given 9 sessions a host restart parked, each with a delivery and a requested wake #when the carrier sweeps with plenty of memory #then all 9 are opened and woken", async () => {
    const { fake, store, carrier, path } = await setup({ memoryHeadroom: () => 64 * GIB })
    const ids = Array.from({ length: 9 }, (_, index) => `parked-${index + 1}`)
    for (const id of ids) await store.woken.request({ durable_id: id, session_file: path(id) })

    await carrier.sweep()

    const rows = await store.woken.list()
    expect(rows.map((row) => [row.durable_id, row.state]).sort()).toEqual(ids.map((id) => [id, "open"]).sort())
    expect(sent(fake, "open_session")).toHaveLength(9)
    expect(sent(fake, "wake")).toHaveLength(9)
  })

  test("#given host memory headroom below the floor #when a session is woken #then the wake is deferred typed host_memory_pressure with the numbers, nothing opens, the row stays requested, and it opens once the probe reports enough", async () => {
    let available = 512 * 1024 * 1024
    const { fake, store, carrier, path } = await setup({ memoryHeadroom: () => available })
    path("s1")

    expect(await carrier.wake("s1")).toEqual({
      kind: "host_memory_pressure",
      available_bytes: 512 * 1024 * 1024,
      floor_bytes: GIB,
    })
    expect(sent(fake, "open_session")).toEqual([])
    expect(await store.woken.list()).toMatchObject([{ durable_id: "s1", state: "requested" }])
    expect(await store.sessionWait.waitingOn({ durable_id: "s1" })).toEqual({ kind: "wake" })

    available = 8 * GIB
    await carrier.sweep()
    expect(await store.woken.list()).toMatchObject([{ durable_id: "s1", state: "open" }])
    expect(sent(fake, "open_session")).toHaveLength(1)
    expect(sent(fake, "wake")).toHaveLength(1)
  })

  // #14363 review L1: under a cgroup limit at or below 1 GiB the room never reaches a fixed 1 GiB, so no wake ever ran.
  test("#given a 768 MiB cgroup whose floor is one wake's cost, 409 MiB, and 500 MiB of room #when a session is woken #then it opens and wakes", async () => {
    const { fake, store, carrier, path } = await setup({
      memoryHeadroom: () => 500 * 1024 * 1024,
      memoryFloor: () => 409 * 1024 * 1024,
    })
    await store.woken.request({ durable_id: "s1", session_file: path("s1") })

    await carrier.sweep()

    expect(await store.woken.list()).toMatchObject([{ durable_id: "s1", state: "open" }])
    expect(sent(fake, "wake")).toHaveLength(1)
  })

  test("#given room below that floor #when a session is woken #then the deferral names the floor it was measured against", async () => {
    const { carrier, path } = await setup({
      memoryHeadroom: () => 300 * 1024 * 1024,
      memoryFloor: () => 409 * 1024 * 1024,
    })
    path("s1")
    expect(await carrier.wake("s1")).toEqual({
      kind: "host_memory_pressure",
      available_bytes: 300 * 1024 * 1024,
      floor_bytes: 409 * 1024 * 1024,
    })
  })
})
