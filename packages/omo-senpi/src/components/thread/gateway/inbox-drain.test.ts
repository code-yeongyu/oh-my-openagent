import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { EndpointLiveness, GatewayEndpointPort, SessionControlDrainResult } from "./adapter"
import { SESSION_CONTROL_DELIVERY_TYPE } from "./constants"
import { createInboxDrain, type InboxDrainOptions } from "./drain"
import { createGatewayEngine, resolveFromEntries, type GatewayAddressEntry, type GatewayEngine } from "./engine"
import { gatewayInboxDirectory } from "./paths"
import { processStartTime } from "./process-identity"
import {
  createControlEndpointRegistrant,
  type ControlEndpointRegistrant,
  type SenpiWakeEvent,
  type SessionControlActionsPort,
} from "./registration"
import { createGatewayStore, type GatewayStore } from "./store"
import { FakeSessionRuntime } from "./testing/fake-runtime"
import type { DeliveryRow, DeliveryState, GatewayDeliveryResult, ProcessIdentity } from "./types"

type Reason = "idle" | "submission" | "draft_cleared" | "command" | "inbox" | "emitted" | "continue"
const REASON_PRIORITY: readonly Reason[] = [
  "submission",
  "draft_cleared",
  "idle",
  "continue",
  "command",
  "emitted",
  "inbox",
]

/**
 * `pi.session` of one terminal, mirroring senpi's `session-control-wake.ts` / `-lifecycle.ts`: one
 * drain pass at a time, edges arriving during a pass coalesced into exactly one more, a first
 * `inbox` pass right after registration, idle / emitted edges from the runtime, and the clean-exit
 * question `isSessionReferenced` asked when the registration is disposed. `crash()` is the process
 * dying: no edge reaches the drain again. The inbox watcher is modelled without `fs.watch` timing:
 * `observeInbox()` diffs the inbox listing and, when an entry appeared or disappeared, raises one
 * `inbox` edge; it runs after every pass (the drain's own marker deletions) and whenever a test
 * says a sender's marker landed.
 */
class FakeSessionControl implements SessionControlActionsPort {
  readonly passes: Reason[] = []
  readonly errors: string[] = []
  persisted = 0
  referencedAtExit: boolean | undefined
  private drainFn:
    | ((
        event: SenpiWakeEvent,
      ) => SessionControlDrainResult | undefined | Promise<SessionControlDrainResult | undefined>)
    | undefined
  private inboxDir: string | undefined
  private inboxListing = ""
  private crashed = false
  private running = false
  private next:
    { reasons: Set<Reason>; ids: Set<string>; waiters: Array<(result: SessionControlDrainResult) => void> } | undefined
  private idleWaiters: Array<() => void> = []

  constructor(readonly runtime: FakeSessionRuntime) {
    runtime.onEmitted(() => void this.wake("emitted"))
    runtime.onIdle(() => void this.wake("idle"))
  }

  readonly registerControlEndpoint: SessionControlActionsPort["registerControlEndpoint"] = async (options) => {
    mkdirSync(options.inboxDir, { recursive: true, mode: 0o700 })
    this.drainFn = options.drain
    this.inboxDir = options.inboxDir
    this.inboxListing = this.listInbox()
    void this.wake("inbox")
    return {
      status: "registered",
      socket: "fake:tui",
      dispose: async () => {
        await this.settled()
        this.drainFn = undefined
        this.referencedAtExit = (await options.isSessionReferenced?.()) ?? false
      },
    }
  }

  readonly admissionGate: SessionControlActionsPort["admissionGate"] = () => this.runtime.admissionGate()
  readonly admitExternalMessage: SessionControlActionsPort["admitExternalMessage"] = (input) =>
    this.runtime.admitExternalMessage(input)
  readonly listAdmittedDeliveries: SessionControlActionsPort["listAdmittedDeliveries"] = () =>
    this.runtime.listAdmittedDeliveries()
  readonly persistHeaderNow: SessionControlActionsPort["persistHeaderNow"] = async () => {
    this.persisted += 1
  }

  /** The watcher's edge: one `inbox` wake when the listing changed since it was last looked at. */
  observeInbox(): void {
    const listing = this.listInbox()
    if (listing === this.inboxListing) return
    this.inboxListing = listing
    void this.wake("inbox")
  }

  inboxPasses(): number {
    return this.passes.filter((reason) => reason === "inbox").length
  }

  private listInbox(): string {
    if (this.inboxDir === undefined || !existsSync(this.inboxDir)) return ""
    return readdirSync(this.inboxDir).sort().join("\n")
  }

  crash(): void {
    this.crashed = true
    this.drainFn = undefined
  }

  submit(): void {
    this.runtime.submitDraft()
    void this.wake("submission")
  }

  wake(reason: Reason, ids: readonly string[] = []): Promise<SessionControlDrainResult> {
    if (this.crashed || this.drainFn === undefined) return Promise.resolve({ admitted: [] })
    this.next ??= { reasons: new Set(), ids: new Set(), waiters: [] }
    const batch = this.next
    batch.reasons.add(reason)
    for (const id of ids) batch.ids.add(id)
    const settled = new Promise<SessionControlDrainResult>((resolve) => batch.waiters.push(resolve))
    if (!this.running) void this.run()
    return settled
  }

  /** Resolves once no pass is running and none is queued: the edge-driven system is quiescent. */
  settled(): Promise<void> {
    if (!this.running && this.next === undefined) return Promise.resolve()
    return new Promise((resolve) => this.idleWaiters.push(resolve))
  }

  private async run(): Promise<void> {
    this.running = true
    try {
      for (let batch = this.next; batch !== undefined; batch = this.next) {
        this.next = undefined
        const reasons = REASON_PRIORITY.filter((candidate) => batch.reasons.has(candidate))
        const reason = reasons[0] ?? "inbox"
        this.passes.push(reason)
        let result: SessionControlDrainResult = { admitted: [] }
        const drain = this.drainFn
        if (drain !== undefined && !this.crashed) {
          try {
            result = (await drain({
              type: "session_control_wake",
              reason,
              reasons,
              ...(batch.ids.size > 0 ? { delivery_ids: [...batch.ids] } : {}),
            })) ?? { admitted: [] }
          } catch (error) {
            this.errors.push(error instanceof Error ? error.message : String(error))
          }
        }
        if (!this.crashed && this.drainFn !== undefined) this.observeInbox()
        for (const waiter of batch.waiters) waiter(result)
      }
    } finally {
      this.running = false
      for (const waiter of this.idleWaiters.splice(0)) waiter()
    }
  }
}

type World = {
  readonly agentDir: string
  readonly clock: { now: number }
  readonly sessionPath: string
  readonly liveness: { value: EndpointLiveness }
  readonly released: string[]
  readonly engine: GatewayEngine
  readonly senderStore: GatewayStore
  readonly process: (options?: {
    readonly reopen?: boolean
    readonly beforeClaim?: () => Promise<void>
    readonly drain?: Pick<InboxDrainOptions, "_test">
  }) => Promise<Proc>
  readonly current: () => Proc | undefined
}

type Proc = {
  readonly runtime: FakeSessionRuntime
  readonly control: FakeSessionControl
  readonly store: GatewayStore
  readonly registrant: ControlEndpointRegistrant
}

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
})

async function world(): Promise<World> {
  const agentDir = realpathSync(mkdtempSync(join(tmpdir(), "omo-inbox-drain-")))
  disposers.push(async () => rmSync(agentDir, { recursive: true, force: true }))
  mkdirSync(join(agentDir, "sessions"), { recursive: true })
  const clock = { now: Date.UTC(2026, 8, 29, 1, 0, 0) }
  const now = () => clock.now
  const sessionPath = join(agentDir, "sessions", "B.jsonl")
  const liveness = { value: "dead" as EndpointLiveness }
  const released: string[] = []
  let proc: Proc | undefined

  const entries = (): readonly GatewayAddressEntry[] => [
    {
      thread_id: "B",
      name: "b-terminal",
      status: liveness.value === "routable" ? "live" : "resumable",
      cwd: agentDir,
      created_at: new Date(clock.now).toISOString(),
      updated_at: new Date(clock.now).toISOString(),
      endpoint: { kind: "tui", socket: "fake:tui", routing_id: "B", durable_session_id: "B" },
      liveness: liveness.value,
    },
  ]
  const endpoints: GatewayEndpointPort = {
    wake: async (_endpoint, deliveryIds) => {
      if (proc === undefined || liveness.value !== "routable") throw new Error("the terminal did not answer")
      return await proc.control.wake("command", deliveryIds)
    },
    releaseSession: async (endpoint) => {
      released.push(endpoint.socket)
      throw new Error("a terminal is never released")
    },
  }
  const senderStore = createGatewayStore({ agentDir, now })
  disposers.push(() => senderStore.dispose())
  const engine = createGatewayEngine({
    store: senderStore,
    endpoints,
    resolve: resolveFromEntries(entries, () => agentDir),
    now,
  })

  const process: World["process"] = async (options = {}) => {
    const runtime = new FakeSessionRuntime(sessionPath, "B", agentDir, { reopen: options.reopen === true })
    const control = new FakeSessionControl(runtime)
    const store = createGatewayStore({ agentDir, now })
    disposers.push(() => store.dispose())
    const beforeClaim = options.beforeClaim
    const receiver: GatewayStore = beforeClaim
      ? {
          ...store,
          claim: async (request) => {
            await beforeClaim()
            return store.claim(request)
          },
        }
      : store
    const registrant = createControlEndpointRegistrant({
      control,
      agentDir: () => agentDir,
      _test: { store: receiver, drain: { now, ...(options.drain ?? {}) } },
    })
    const outcome = await registrant.start({
      durableId: "B",
      sessionPath: () => sessionPath,
      isIdle: () => runtime.phaseValue === "idle",
    })
    expect(outcome).toEqual({ status: "registered", socket: "fake:tui" })
    await control.settled()
    proc = { runtime, control, store, registrant }
    liveness.value = "routable"
    return proc
  }
  return { agentDir, clock, sessionPath, liveness, released, engine, senderStore, process, current: () => proc }
}

function okId(result: GatewayDeliveryResult): string {
  if (result.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(result)}`)
  return result.delivery_id
}

async function send(w: World, text: string): Promise<GatewayDeliveryResult> {
  return await w.engine.deliver({ sender: { kind: "session", durable_id: "A" }, target: "B", text })
}

async function stateOf(store: GatewayStore, id: string): Promise<DeliveryState | undefined> {
  return (await store.deliveryView(id))?.row.state
}

function tokensOnDisk(path: string): string[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { type?: string; customType?: string; details?: { delivery_id?: string } })
    .flatMap((entry) =>
      entry.type === "custom_message" &&
      entry.customType === SESSION_CONTROL_DELIVERY_TYPE &&
      typeof entry.details?.delivery_id === "string"
        ? [entry.details.delivery_id]
        : [],
    )
}

function markerExists(w: World, id: string): boolean {
  return existsSync(join(gatewayInboxDirectory(w.agentDir, "B"), id))
}

async function deadIdentity(): Promise<ProcessIdentity> {
  const child = Bun.spawn(["cat"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" })
  const startTime = await processStartTime(child.pid)
  child.stdin.end()
  await child.exited
  // win32 has no `ps`: the store records no start time there and judges a claimant by its pid alone (process-identity.ts)
  if (startTime === null && process.platform !== "win32") throw new Error("could not read the holder's start time")
  return { pid: child.pid, process_start_time: startTime, instance_id: randomUUID(), runtime_instance: null }
}

describe("session inbox drain through the control endpoint registrant", () => {
  test("#given three deliveries queued while the terminal was offline #when it registers and one drain pass takes them all #then they are admitted and written in seq order, one transcript entry each", async () => {
    // given
    const w = await world()
    const ids = [okId(await send(w, "one")), okId(await send(w, "two")), okId(await send(w, "three"))]

    // when
    const b = await w.process()
    b.runtime.endTurn()
    await b.control.settled()
    b.runtime.endTurn()
    await b.control.settled()

    // then
    // The next two join the first one's start: queued for its first steering poll, then the first starts the turn.
    const [first, second, third] = ids
    expect(b.runtime.enqueueCalls).toEqual([
      { lane: "steer", delivery_id: second },
      { lane: "steer", delivery_id: third },
      { lane: "start", delivery_id: first },
    ])
    expect(tokensOnDisk(w.sessionPath)).toEqual(ids)
    expect(await Promise.all(ids.map((id) => stateOf(w.senderStore, id)))).toEqual(["applied", "applied", "applied"])
    expect(b.control.persisted).toBe(1)
  })

  test("#given an idle terminal #when one delivery arrives #then the wake round-trip starts it and the emitted edge alone makes it applied", async () => {
    const w = await world()
    const b = await w.process()
    const result = await send(w, "hello idle")
    await b.control.settled()
    expect(result).toMatchObject({ kind: "ok", delivery: { kind: "new_turn" }, endpoint_kind: "tui" })
    const id = okId(result)
    expect({ state: await stateOf(w.senderStore, id), tokens: tokensOnDisk(w.sessionPath) }).toEqual({
      state: "applied",
      tokens: [id],
    })
  })

  test("#given the user is composing a draft #when a delivery arrives and its marker lands #then the receiver writes nothing, takes at most one inbox wake and keeps the marker; Enter then runs the draft first and applies the delivery exactly once", async () => {
    // given
    const w = await world()
    const b = await w.process()
    b.runtime.typeDraft()
    const writesBefore = (await b.store.stats()).writes
    const inboxBefore = b.control.inboxPasses()

    // when: the send's own wake is the first pass; the sender's marker then reaches the watcher
    const result = await send(w, "while you type")
    const id = okId(result)
    b.control.observeInbox()
    await b.control.settled()
    b.control.observeInbox()
    await b.control.settled()
    const held = {
      writes: (await b.store.stats()).writes - writesBefore,
      inboxWakes: b.control.inboxPasses() - inboxBefore,
      state: await stateOf(b.store, id),
      marker: markerExists(w, id),
      row: (await b.store.deliveryView(id))?.row,
    }
    const inboxBeforeEnter = b.control.inboxPasses()
    b.control.submit()
    await b.control.settled()
    b.runtime.endTurn()
    await b.control.settled()

    // then
    expect(result).toMatchObject({ kind: "ok", delivery: { kind: "follow_up" } })
    expect({
      writes: held.writes,
      state: held.state,
      marker: held.marker,
      attempt: held.row?.attempt,
      claimedBy: held.row?.admitted_by ?? null,
    }).toEqual({ writes: 0, state: "queued", marker: true, attempt: 0, claimedBy: null })
    expect(held.inboxWakes).toBeLessThanOrEqual(1)
    expect(b.control.inboxPasses() - inboxBeforeEnter).toBeLessThanOrEqual(1)
    expect(await stateOf(b.store, id)).toBe("applied")
    expect(markerExists(w, id)).toBe(false)
    const lines = readFileSync(w.sessionPath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type: string; message?: { role?: string } })
    const draftAt = lines.findIndex((line) => line.type === "message" && line.message?.role === "user")
    const deliveryAt = lines.findIndex((line) => line.type === "custom_message")
    expect(draftAt).toBeGreaterThan(0)
    expect(deliveryAt).toBeGreaterThan(draftAt)
    expect(tokensOnDisk(w.sessionPath)).toEqual([id])
    expect(b.runtime.enqueueCount(id)).toBe(1)
  })

  test("a new draft between claim and admission keeps the delivery queued until submission", async () => {
    const w = await world()
    const b = await w.process({
      drain: {
        _test: {
          afterClaim: (row) => {
            if (row.attempt === 1) b.runtime.typeDraft()
          },
        },
      },
    })
    b.runtime.beginUserTurn()
    b.runtime.editorHold = "draft"
    const id = okId(await send(w, "wait for input"))
    b.runtime.editorHold = undefined
    await b.control.wake("command")
    await b.control.wake("inbox")
    expect((await b.store.deliveryView(id))?.row).toMatchObject({ state: "queued", attempt: 1 })
    expect(b.runtime.enqueueCalls).toEqual([])

    b.control.submit()
    await b.control.settled()
    b.runtime.toolBoundary()
    await b.control.settled()
    expect(tokensOnDisk(w.sessionPath)).toEqual([id])
    expect((await b.store.deliveryView(id))?.row).toMatchObject({ state: "applied", attempt: 2 })
  })

  test("a late wake cannot claim for a replaced registration even on the same socket", async () => {
    const w = await world()
    const first = await w.process({
      beforeClaim: () =>
        w.senderStore.registerIncarnation({
          durable_id: "B",
          incarnation: "replacement",
          endpoint: { kind: "tui", socket: "fake:tui" },
        }),
    })
    first.runtime.editorHold = "draft"
    const id = okId(await send(w, "for the current owner"))
    first.runtime.editorHold = undefined
    await first.control.wake("submission")
    expect((await first.store.sessionOwner("B"))?.incarnation).toBe("replacement")
    expect((await first.store.deliveryView(id))?.row).toMatchObject({ state: "queued", attempt: 0 })
    expect(markerExists(w, id)).toBe(true)
    expect(first.runtime.enqueueCalls).toEqual([])

    await first.registrant.stop()
    const next = await w.process({ reopen: true })
    expect(next.runtime.enqueueCount(id)).toBe(1)
    expect(await stateOf(next.store, id)).toBe("applied")
    expect(tokensOnDisk(w.sessionPath)).toEqual([id])
  })

  test("an opening at claim stops the batch, then hand-back admits both deliveries in order", async () => {
    const w = await world()
    const key = { durable_id: "B" }
    let generation: number | undefined
    let released = false
    async function releaseOpening() {
      if (generation === undefined) throw new Error("no opening to release")
      expect((await w.senderStore.woken.end({ ...key, generation })).kind).toBe("ended")
      released = true
    }
    const b = await w.process({
      beforeClaim: async () => {
        // If this pass tries the second row, the opening ends just in time for it to overtake the first.
        if (released) return
        if (generation !== undefined) return releaseOpening()
        await w.senderStore.woken.request({ ...key, session_file: w.sessionPath })
        const started = await w.senderStore.woken.start(key)
        if (started.kind !== "started") throw new Error(started.kind)
        generation = started.row.generation
      },
    })
    b.runtime.beginUserTurn()
    b.runtime.editorHold = "draft"
    const ids = [okId(await send(w, "first")), okId(await send(w, "second"))]
    await b.control.settled()
    b.runtime.editorHold = undefined
    const result = await b.control.wake("submission")
    expect(b.runtime.enqueueCalls).toEqual([])
    expect(result.admitted).toContainEqual({ delivery_id: ids[0], kind: "held_draft" })
    expect(await b.store.woken.gated(key)).toBe(true)
    for (const id of ids) {
      expect((await b.store.deliveryView(id))?.row).toMatchObject({ state: "queued", attempt: 0 })
      expect(markerExists(w, id)).toBe(true)
    }

    await releaseOpening()
    await b.control.wake("inbox")
    b.runtime.toolBoundary()
    await b.control.settled()
    expect(tokensOnDisk(w.sessionPath)).toEqual(ids)
    for (const id of ids) expect((await b.store.deliveryView(id))?.row).toMatchObject({ state: "applied", attempt: 1 })
  })

  test("#given a turn is running #when a delivery arrives and three more wakes come before the turn ends #then it is admitted once into the follow-up queue and applied only once its entry is written", async () => {
    const w = await world()
    const b = await w.process()
    b.runtime.beginUserTurn()
    const id = okId(await send(w, "after this turn"))
    for (let index = 0; index < 3; index++) await b.control.wake("inbox")
    const midTurn = await stateOf(b.store, id)
    b.runtime.endTurn()
    await b.control.settled()
    expect({
      midTurn,
      final: await stateOf(b.store, id),
      enqueued: b.runtime.enqueueCount(id),
      tokens: tokensOnDisk(w.sessionPath),
    }).toEqual({ midTurn: "admitted", final: "applied", enqueued: 1, tokens: [id] })
  })

  test("#given the terminal is not running #when a delivery is sent and the session is resumed later #then it is queued_offline first and the resumed session drains it once", async () => {
    const w = await world()
    const result = await send(w, "for later")
    const id = okId(result)
    expect(result).toMatchObject({ kind: "ok", delivery: { kind: "queued_offline" } })
    expect(markerExists(w, id)).toBe(true)
    const b = await w.process()
    await b.control.settled()
    expect({
      state: await stateOf(b.store, id),
      tokens: tokensOnDisk(w.sessionPath),
      marker: markerExists(w, id),
    }).toEqual({ state: "applied", tokens: [id], marker: false })
  })

  test("#given a stopped (SIGSTOPped) terminal #when a delivery is sent and the terminal continues #then it is queued_offline with its row committed, and the continue edge alone applies it once with no second send", async () => {
    const w = await world()
    const b = await w.process()
    w.liveness.value = "live_unresponsive"
    const result = await send(w, "while stopped")
    const id = okId(result)
    expect(result).toMatchObject({ kind: "ok", delivery: { kind: "queued_offline" } })
    expect(await stateOf(b.store, id)).toBe("queued")
    w.liveness.value = "routable"
    await b.control.wake("continue")
    await b.control.settled()
    expect({ state: await stateOf(b.store, id), tokens: tokensOnDisk(w.sessionPath), released: w.released }).toEqual({
      state: "applied",
      tokens: [id],
      released: [],
    })
  })

  test("#given a sender that committed and died before its wake #when only the inbox marker's edge reaches the terminal #then the delivery is applied once", async () => {
    const w = await world()
    const b = await w.process()
    w.liveness.value = "dead"
    const id = okId(await send(w, "orphaned wake"))
    w.liveness.value = "routable"
    expect(markerExists(w, id)).toBe(true)
    await b.control.wake("inbox")
    await b.control.settled()
    expect({ state: await stateOf(b.store, id), tokens: tokensOnDisk(w.sessionPath) }).toEqual({
      state: "applied",
      tokens: [id],
    })
  })

  test("#given a live_unresponsive (suspended or remote) terminal #when deliveries are sent to it #then it is never released or reopened elsewhere, and its queued message is applied once after it answers again", async () => {
    const w = await world()
    const b = await w.process()
    w.liveness.value = "live_unresponsive"
    const id = okId(await send(w, "suspended"))
    expect(w.released).toEqual([])
    expect(b.runtime.enqueueCount(id)).toBe(0)
    w.liveness.value = "routable"
    await b.control.wake("continue")
    await b.control.settled()
    expect({
      state: await stateOf(b.store, id),
      enqueued: b.runtime.enqueueCount(id),
      tokens: tokensOnDisk(w.sessionPath),
      released: w.released,
    }).toEqual({ state: "applied", enqueued: 1, tokens: [id], released: [] })
  })

  test("#given a fresh session holding only its header and a draft #when a delivery is held and the user exits without submitting, then reopens the same session #then the file is kept (referenced) and the reopened session applies the delivery once under the same durable id", async () => {
    // given
    const w = await world()
    const first = await w.process()
    first.runtime.typeDraft()
    const id = okId(await send(w, "held across exit"))

    // when
    await first.registrant.stop()
    w.liveness.value = "dead"
    const reopened = await w.process({ reopen: true })

    // then
    expect(first.control.referencedAtExit).toBe(true)
    expect(JSON.parse(readFileSync(w.sessionPath, "utf8").split("\n")[0] ?? "{}")).toMatchObject({
      type: "session",
      id: "B",
    })
    expect({
      state: await stateOf(reopened.store, id),
      tokens: tokensOnDisk(w.sessionPath),
      enqueued: reopened.runtime.enqueueCount(id),
    }).toEqual({ state: "applied", tokens: [id], enqueued: 1 })
  })

  describe("crash between the two phases, then a fresh process for the same durable id", () => {
    type Fault = "after_claim" | "after_start" | "after_start_header_only" | "after_mid_turn_queue"

    async function crashThenResume(fault: Fault) {
      const w = await world()
      const dead = await deadIdentity()
      let victim: Proc | undefined
      const crash = (): never => {
        victim?.control.crash()
        throw new Error(`simulated crash ${fault}`)
      }
      victim = await w.process({
        drain: {
          _test: {
            identity: dead,
            ...(fault === "after_claim"
              ? { afterClaim: (_row: DeliveryRow) => crash() }
              : { afterAdmit: (_row: DeliveryRow, _kind: string) => crash() }),
          },
        },
      })
      if (fault === "after_start")
        appendFileSync(
          w.sessionPath,
          `${JSON.stringify({ type: "message", message: { role: "assistant", content: "earlier answer" } })}\n`,
        )
      if (fault === "after_mid_turn_queue") victim.runtime.beginUserTurn()
      const id = okId(await send(w, `fault ${fault}`))
      await victim.control.settled()
      const crashedState = await stateOf(w.senderStore, id)
      const tokensAtCrash = tokensOnDisk(w.sessionPath)
      w.liveness.value = "dead"
      const fresh = await w.process({ reopen: true })
      if (fault === "after_mid_turn_queue") {
        fresh.runtime.endTurn()
        await fresh.control.settled()
      }
      return { id, crashedState, tokensAtCrash, victim, fresh, sessionPath: w.sessionPath, store: fresh.store }
    }

    test("#given a crash after T1 and before the runtime call #when a fresh process registers #then the row is re-admitted exactly once", async () => {
      const run = await crashThenResume("after_claim")
      expect({
        crashed: run.crashedState,
        victimEnqueued: run.victim.runtime.enqueueCount(run.id),
        freshEnqueued: run.fresh.runtime.enqueueCount(run.id),
      }).toEqual({ crashed: "admitting", victimEnqueued: 0, freshEnqueued: 1 })
      expect(tokensOnDisk(run.sessionPath)).toEqual([run.id])
    })

    test("#given a crash after the runtime started the turn and wrote the entry, on a session that already had an assistant message #when a fresh process registers #then the disk token makes it applied and it is not re-admitted", async () => {
      const run = await crashThenResume("after_start")
      expect({
        crashed: run.crashedState,
        atCrash: run.tokensAtCrash,
        final: await stateOf(run.store, run.id),
        freshEnqueued: run.fresh.runtime.enqueueCount(run.id),
        tokens: tokensOnDisk(run.sessionPath),
      }).toEqual({ crashed: "admitting", atCrash: [run.id], final: "applied", freshEnqueued: 0, tokens: [run.id] })
    })

    test("#given the same crash on a fresh session holding only its header #when a fresh process registers under the same durable id #then the row is applied and not re-admitted", async () => {
      const run = await crashThenResume("after_start_header_only")
      const header = JSON.parse(readFileSync(run.sessionPath, "utf8").split("\n")[0] ?? "{}") as { id?: string }
      expect({
        header: header.id,
        final: await stateOf(run.store, run.id),
        freshEnqueued: run.fresh.runtime.enqueueCount(run.id),
        tokens: tokensOnDisk(run.sessionPath),
      }).toEqual({ header: "B", final: "applied", freshEnqueued: 0, tokens: [run.id] })
    })

    test("#given a crash after a mid-turn queued admission the runtime never wrote #when a fresh process registers #then the dead claimant's row goes back to queued and is admitted exactly once", async () => {
      const run = await crashThenResume("after_mid_turn_queue")
      expect({
        crashed: run.crashedState,
        atCrash: run.tokensAtCrash,
        freshEnqueued: run.fresh.runtime.enqueueCount(run.id),
        final: await stateOf(run.store, run.id),
        tokens: tokensOnDisk(run.sessionPath),
      }).toEqual({ crashed: "admitting", atCrash: [], freshEnqueued: 1, final: "applied", tokens: [run.id] })
    })
  })

  test("#given a delivery waiting for a terminal whose endpoint takes its first wake while it registers #when registration runs #then that wake's drain pass reads the store only after the session's incarnation is recorded, and the delivery is admitted", async () => {
    const w = await world()
    const id = okId(await send(w, "before registration"))
    const runtime = new FakeSessionRuntime(w.sessionPath, "B", w.agentDir)
    const control = new FakeSessionControl(runtime)
    const store = createGatewayStore({ agentDir: w.agentDir, now: () => w.clock.now })
    disposers.push(() => store.dispose())
    let entered!: () => void
    const drainEntered = new Promise<void>((resolve) => {
      entered = resolve
    })
    let incarnationRecorded = false
    const drainReads: { readonly op: string; readonly incarnationRecorded: boolean }[] = []
    // Every store operation but the registrant's own (the identity read and the incarnation write) is a drain pass reading the store.
    const recording = Object.fromEntries(
      Object.entries(store).map(([name, value]) => [
        name,
        typeof value !== "function"
          ? value
          : (...args: unknown[]) => {
              if (name !== "identity" && name !== "registerIncarnation" && name !== "dispose")
                drainReads.push({ op: name, incarnationRecorded })
              return (value as (...a: unknown[]) => unknown).apply(store, args)
            },
      ]),
    ) as GatewayStore
    // The incarnation write starts only once the first wake reached the drain, plus one worker round trip: a drain that did not wait for it would read the store first.
    const slowIncarnation: GatewayStore = {
      ...recording,
      registerIncarnation: async (request) => {
        await drainEntered
        await store.journalMode()
        await store.registerIncarnation(request)
        incarnationRecorded = true
      },
    }
    // The fake asks for its first `inbox` pass inside registerControlEndpoint, as senpi does.
    const port: SessionControlActionsPort = {
      ...control,
      registerControlEndpoint: async (options) =>
        await control.registerControlEndpoint({
          ...options,
          drain: async (event) => {
            entered()
            return await options.drain(event)
          },
        }),
    }
    const registrant = createControlEndpointRegistrant({
      control: port,
      agentDir: () => w.agentDir,
      _test: { store: slowIncarnation, drain: { now: () => w.clock.now } },
    })
    expect(await registrant.start({ durableId: "B", sessionPath: () => w.sessionPath, isIdle: () => true })).toEqual({
      status: "registered",
      socket: "fake:tui",
    })
    await control.settled()
    await registrant.stop()
    expect({
      drained: drainReads.length > 0,
      beforeIncarnation: drainReads.filter((read) => !read.incarnationRecorded),
      state: await stateOf(w.senderStore, id),
    }).toEqual({ drained: true, beforeIncarnation: [], state: "applied" })
  })

  test("#given the store cannot record the session's incarnation #when the terminal registers #then registration fails, no endpoint is exposed, and a delivery sent to it stays queued", async () => {
    const w = await world()
    const runtime = new FakeSessionRuntime(w.sessionPath, "B", w.agentDir)
    const control = new FakeSessionControl(runtime)
    const store = createGatewayStore({ agentDir: w.agentDir })
    disposers.push(() => store.dispose())
    const failing: GatewayStore = {
      ...store,
      registerIncarnation: async () => {
        throw new Error("disk I/O error")
      },
    }
    const logs: string[] = []
    const registrant = createControlEndpointRegistrant({
      control,
      agentDir: () => w.agentDir,
      log: (line) => logs.push(line),
      _test: { store: failing },
    })
    const outcome = await registrant.start({ durableId: "B", sessionPath: () => w.sessionPath, isIdle: () => true })
    const id = okId(await send(w, "while unregistered"))
    const wake = await control.wake("command", [id])
    expect({
      outcome,
      endpoint: registrant.currentDrain(),
      wake,
      state: await stateOf(w.senderStore, id),
      enqueued: runtime.enqueueCalls.length,
    }).toEqual({
      outcome: { status: "failed", reason: "disk I/O error" },
      endpoint: undefined,
      wake: { admitted: [] },
      state: "queued",
      enqueued: 0,
    })
    expect(logs.some((line) => line.includes("disk I/O error"))).toBe(true)
  })

  test("#given a registered session #when session_start fires again for the same durable id and then the registrant stops #then it registers once and later edges reach nothing", async () => {
    const w = await world()
    const b = await w.process()
    const again = await b.registrant.start({ durableId: "B", sessionPath: () => w.sessionPath, isIdle: () => true })
    await b.registrant.stop()
    const after = await b.control.wake("command", ["nothing"])
    expect({ again, persisted: b.control.persisted, after }).toEqual({
      again: { status: "already_registered" },
      persisted: 1,
      after: { admitted: [] },
    })
  })

  test("#given a drain that notified queued rows #when rows leave the queue or stop runs #then held and noticed state are pruned", async () => {
    const row = (id: string): DeliveryRow =>
      ({
        delivery_id: id,
        target_durable_id: "B",
        seq: 1,
        state: "queued",
        mode_requested: "auto",
        mode_effective: null,
        expected_turn_id: null,
        reserved_turn_epoch: null,
        body: "hi",
        envelope: {
          actor: "A",
          mode: "auto",
          provenance: { kind: "session", session_id: "A", workspace: "/tmp" },
        },
        hop: 1,
        created_at: 1,
        updated_at: 1,
        expires_at: 60_000,
        reason: null,
        claimant: null,
        ledger_id: null,
        verbatim_text: null,
        verbatim_display_text: null,
        wait_kind: null,
      }) as unknown as DeliveryRow
    let queued: DeliveryRow[] = [row("d-1")]
    const notices: string[] = []
    const drain = createInboxDrain({
      store: {
        now: () => 1,
        identity: async () => ({ pid: 1, process_start_time: "epoch:1", instance_id: "i1", runtime_instance: null }),
        reconcile: async () => ({ queued, dual_runtime: [], turn_epoch_issued: 0, reserved_through: 0 }),
        isReferenced: async () => false,
        busyTimeoutMs: 100,
      } as unknown as GatewayStore,
      runtime: {
        admissionGate: () => ({ can_admit: false, editor_revision: 1, turn_epoch: 1 }),
        listAdmittedDeliveries: () => ({ pending: [], emitted: [] }),
        phase: () => "idle",
        admitExternalMessage: () => ({ kind: "queued", turn_epoch: 1 }),
      },
      durableId: "B",
      sessionPath: () => null,
      notify: (text) => notices.push(text),
    })

    // First pass notifies once; second pass while still queued does not duplicate.
    await drain.drain({ reason: "inbox" })
    await drain.drain({ reason: "inbox" })
    expect(notices.length).toBe(1)
    expect(drain.heldDeliveries().has("d-1")).toBe(true)

    // Once d-1 leaves reconciled.queued, both held and noticed drop it.
    queued = []
    await drain.drain({ reason: "inbox" })
    expect(drain.heldDeliveries().size).toBe(0)

    // If the id is no longer retained in noticed, a subsequent appearance notifies cleanly.
    queued = [row("d-1")]
    await drain.drain({ reason: "inbox" })
    expect(notices.length).toBe(2)

    // stop() clears held state as well.
    drain.stop()
    expect(drain.heldDeliveries().size).toBe(0)
  })
})
