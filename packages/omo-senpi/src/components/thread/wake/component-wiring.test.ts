import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"

import { dirname, join } from "node:path"

import { FakeExtensionAPI } from "../../../../test-support/fake-extension-api"
import { createThreadComponent } from "../component"
import { createFakeDeliveryService, type FakeDeliveryService } from "../consumer/testing/fake-delivery-service"
import type { RegisterControlEndpointOptions } from "../gateway/adapter"
import { createInboxDrain, type IntakeAdmission } from "../gateway/drain"
import type { SessionControlActionsPort } from "../gateway/registration"
import type { GatewayStore } from "../gateway/store"
import { FakeSessionRuntime } from "../gateway/testing/fake-runtime"
import { createGatewayHarness, type GatewayHarness } from "../gateway/testing/harness"
import type { ThreadHost } from "../tools"
import type { CarrierWakeOutcome } from "./carrier"
import { connectCarrierHost } from "./carrier-connection"
import { processIntakeAdmission, type ThreadWakeLatch, type ThreadWakeOptions } from "./runtime"
import { startFakeEngineHost, type FakeEngineHost, type FakeEngineOptions } from "./testing/fake-engine-host"
import { writeSessionFile } from "./testing/fake-wake-host"
import { shortTempDir } from "../../../../test-support/short-tmp"

// #13037 wired into production: the thread component an engine process registers starts ONE carrier for its agent
// directory, gives the local transport the same-device wake, and (on an engine that drops a released session's retained
// record, A8.1) one delivery consumer. Driven through the real component, its real thread_send, a real store and an
// engine host on a real socket.

const TARGET = "dur-target"
let harness: GatewayHarness | undefined
let host: FakeEngineHost | undefined
const latches: ThreadWakeLatch[] = []
afterEach(async () => {
  for (const latch of latches.splice(0)) for (const running of latch.running?.values() ?? []) await running.stop()
  await host?.close()
  host = undefined
  await harness?.dispose()
  harness = undefined
  for (const dir of made.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
    expect(existsSync(dir)).toBe(false)
  }
})

const made: string[] = []
function tempDir(prefix: string): string {
  const dir = shortTempDir(prefix)
  made.push(dir)
  return dir
}

function offlineHost(): ThreadHost {
  const unused = async (): Promise<never> => {
    throw new Error("not used")
  }
  return {
    socket: "/tmp/thread-wake-wiring.sock",
    listSessions: async () => [],
    openSession: unused,
    getMessages: unused,
    getState: unused,
    prompt: unused,
    interrupt: unused,
    setSessionName: unused,
    setModel: unused,
    getAvailableModels: unused,
    setThinkingLevel: unused,
    getAvailableThinkingLevels: unused,
  }
}

function context() {
  return { logger: { info() {}, error() {}, warn() {} }, config: { getFlag: () => undefined } }
}

type Wired = {
  readonly h: GatewayHarness
  readonly fake: FakeEngineHost
  readonly store: GatewayStore
  readonly path: string
  readonly latch: ThreadWakeLatch
  /** The wake options every component this harness registers is given. */
  readonly options: ThreadWakeOptions
  /** Every delay the carrier asked its schedule seam to arm. */
  readonly scheduled: readonly number[]
  /** Resolves with the carrier's outcome for the target's next wake; armed before the trigger, fails after 5 s. */
  readonly woken: () => Promise<CarrierWakeOutcome>
  readonly start: (
    pi?: FakeExtensionAPI,
    session?: { readonly sessionControl?: SessionControlActionsPort; readonly sessionCtx?: unknown },
  ) => Promise<FakeExtensionAPI>
  readonly send: (pi: FakeExtensionAPI, text: string) => Promise<unknown>
}

/** An engine at the wake minimum (A8.1): the least version at which a carrier may open a woken session. */
const ENGINE_AT_MINIMUM: Pick<ThreadWakeOptions, "engineVersion" | "minimumEngine"> = {
  engineVersion: "2026.12.1",
  minimumEngine: "2026.12.1",
}

/**
 * `sessionStores`: each registered component opens and disposes its own gateway store, as production does, and the
 * wake gets none from the test; otherwise one test store is shared by every component and the wake.
 */
async function wire(
  wake: Partial<ThreadWakeOptions> = {},
  targetCwd: string = process.cwd(),
  {
    sessionStores = false,
    engine = {},
  }: { readonly sessionStores?: boolean; readonly engine?: FakeEngineOptions } = {},
): Promise<Wired> {
  const h = (harness = createGatewayHarness())
  const fake = (host = await startFakeEngineHost(engine))
  const store = h.store()
  const path = writeSessionFile(join(h.agentDir, "sessions"), TARGET, { cwd: targetCwd })
  const latch: ThreadWakeLatch = {}
  latches.push(latch)
  const scheduled: number[] = []
  const outcomes: CarrierWakeOutcome[] = []
  let waiting: ((outcome: CarrierWakeOutcome) => void) | undefined
  const woken = (): Promise<CarrierWakeOutcome> =>
    new Promise((resolve, reject) => {
      const early = outcomes.shift()
      if (early !== undefined) return resolve(early)
      const timer = setTimeout(() => reject(new Error(`waited 5s for the carrier to wake ${TARGET}`)), 5_000)
      waiting = (outcome) => {
        clearTimeout(timer)
        resolve(outcome)
      }
    })
  const options: ThreadWakeOptions = {
    env: {},
    latch,
    ...(sessionStores ? {} : { store }),
    connect: () => connectCarrierHost({ socket: fake.socketPath, keyRoot: () => h.agentDir }),
    ensureHost: async () => undefined,
    schedule: (_run, ms) => {
      scheduled.push(ms)
      return () => undefined
    },
    onWake: (durableId, outcome) => {
      if (durableId !== TARGET) return
      const resolve = waiting
      waiting = undefined
      if (resolve === undefined) outcomes.push(outcome)
      else resolve(outcome)
    },
    ...wake,
  }
  const start = async (
    pi = new FakeExtensionAPI(),
    session: { readonly sessionControl?: SessionControlActionsPort; readonly sessionCtx?: unknown } = {},
  ): Promise<FakeExtensionAPI> => {
    pi.cwd = process.cwd()
    createThreadComponent({
      host: offlineHost(),
      stateDirectory: join(h.agentDir, "state"),
      agentDir: () => h.agentDir,
      ...(sessionStores ? {} : { store }),
      ...(session.sessionControl === undefined ? {} : { sessionControl: session.sessionControl }),
      callerSessionId: () => "dur-sender",
      wake: options,
    }).register(pi as never, context() as never)
    await pi.dispatch(
      "session_start",
      { type: "session_start" },
      session.sessionCtx ?? { mode: "tui", agentDir: h.agentDir },
    )
    // The wake runtime is a lazy sidecar: awaiting the same (cached) module lets the component's start callback run
    // first, so the latch below is settled, never a race with the import.
    await import("#omo-wake-runtime")
    await latch.running?.get(h.agentDir)?.ready
    return pi
  }
  const send = async (pi: FakeExtensionAPI, text: string): Promise<unknown> => {
    const tool = pi.tools.find((entry) => entry.name === "thread_send") as
      | { readonly execute: (...args: unknown[]) => Promise<{ readonly details: { readonly result: unknown } }> }
      | undefined
    if (tool === undefined) throw new Error("thread_send is not registered")
    return (await tool.execute("call-1", { thread: TARGET, message: text }, undefined, undefined, {})).details.result
  }
  return { h, fake, store, path, latch, options, scheduled, woken, start, send }
}

async function drainWoken(
  store: GatewayStore,
  path: string,
  admitIntake?: (device: string) => Promise<IntakeAdmission>,
): Promise<readonly string[]> {
  const runtime = new FakeSessionRuntime(path, TARGET, process.cwd(), { reopen: true })
  const drain = createInboxDrain({
    store,
    runtime,
    durableId: TARGET,
    sessionPath: () => path,
    wakeGated: () => store.woken.gated({ durable_id: TARGET }),
    ...(admitIntake === undefined ? {} : { admitIntake }),
  })
  const emitted = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("waited 5s for the woken session to admit its delivery")), 5_000)
    runtime.onEmitted(() => {
      clearTimeout(timer)
      resolve()
    })
  })
  try {
    await drain.drain({ reason: "inbox" })
    await emitted
    await drain.drain({ reason: "emitted" })
    runtime.endTurn()
    await drain.drain({ reason: "idle" })
    await drain.drain({ reason: "inbox" })
  } finally {
    drain.stop()
  }
  return runtime.enqueueCalls.map((call) => call.delivery_id)
}

const opens = (fake: FakeEngineHost) => fake.frames.filter((frame) => frame.type === "open_session")

function inboundRecord(deliveryId: string): Record<string, unknown> {
  return {
    type: "admit_external_message",
    sessionId: TARGET,
    deliveryId,
    text: `OMO_GATEWAY v=1\nsource=peer_agent\n\n${deliveryId}`,
    displayText: deliveryId,
    sender: { kind: "agent", session_id: "sender-on-b" },
    deliverAs: "followUp",
    chainCount: 1,
  }
}

describe("the same-device wake through the registered thread component", () => {
  test("#given an engine process with the thread component and the same-device switch on #when its thread_send names a session that is not running #then the carrier opens that session by path on the operator host and its drain admits the delivery once", async () => {
    const w = await wire({
      ...ENGINE_AT_MINIMUM,
      loadConfig: () => ({ config: { session_wake: { same_device: true } } }),
    })
    const pi = await w.start()
    const woken = w.woken()
    expect(await w.send(pi, "wake up and answer")).toMatchObject({
      kind: "ok",
      delivery: { kind: "follow_up", waiting_on: { kind: "wake" } },
    })
    expect(await woken).toMatchObject({ kind: "open" })
    // The exact frame: the wake open carries its path, the target session's cwd and retain_on_disconnect, and
    // nothing else (no permission preset, no attended field) beside the transport's request id.
    const [first] = opens(w.fake)
    const { id, ...frame } = (first ?? {}) as { readonly id?: unknown } & Record<string, unknown>
    expect(typeof id).toBe("string")
    expect(frame).toEqual({ type: "open_session", sessionPath: w.path, cwd: process.cwd(), retain_on_disconnect: true })
    expect(w.fake.frames.filter((frame) => frame.type === "wake")).toHaveLength(1)
    const [row] = await w.store.list({ target_durable_id: TARGET })
    expect(await drainWoken(w.store, w.path)).toEqual([row?.delivery_id])
  })

  // The default answer with no configuration override: nothing is set, so the schema default decides and the send
  // wakes its target exactly as an explicit opt-in would.
  test("#given an omo configuration with no session_wake setting at all #when thread_send names a session that is not running #then the carrier opens it and its drain admits the delivery once", async () => {
    const noConfigHome = tempDir("omo-wake-no-config-")
    const w = await wire({ ...ENGINE_AT_MINIMUM, env: { HOME: noConfigHome } })
    const pi = await w.start()
    const woken = w.woken()
    expect(await w.send(pi, "no setting needed")).toMatchObject({
      kind: "ok",
      delivery: { kind: "follow_up", waiting_on: { kind: "wake" } },
    })
    expect(await woken).toMatchObject({ kind: "open" })
    expect(opens(w.fake)).toEqual([expect.objectContaining({ sessionPath: w.path })])
    const [row] = await w.store.list({ target_durable_id: TARGET })
    expect(await drainWoken(w.store, w.path)).toEqual([row?.delivery_id])
  })

  test("#given two sessions of one engine process register the thread component #when both start #then one carrier serves the agent directory", async () => {
    const w = await wire({
      ...ENGINE_AT_MINIMUM,
      loadConfig: () => ({ config: { session_wake: { same_device: true } } }),
    })
    await w.start()
    const second = await w.start()
    expect(w.latch.running?.size).toBe(1)
    const woken = w.woken()
    await w.send(second, "from the second session")
    expect(await woken).toMatchObject({ kind: "open" })
    expect(opens(w.fake)).toHaveLength(1)
  })

  // A host the device service cold-starts has no session yet: it loads omo through a `warm` (`omo daemon run` sends
  // one after its ensure), with no session_start. The operator daemon declares its delivery consumer right then; any
  // other host still waits for a session.
  test.each([
    ["the operator daemon", true],
    ["another host", false],
  ])(
    "#given %s loads the thread component with no session open #when the component registers #then the delivery consumer is declared only on the operator daemon",
    async (_what, operatorDaemon) => {
      const service = createFakeDeliveryService({ admitted: true })
      const daemonSocket = join(tempDir("omo-wake-daemon-"), "rpc.sock")
      const w = await wire({
        ...ENGINE_AT_MINIMUM,
        env: { OMO_RPC_SOCKET_PATH: daemonSocket },
        deliveries: async () => service.port,
      })
      const pi = new FakeExtensionAPI()
      pi.cwd = process.cwd()
      Object.assign(pi, {
        sessionContext: {
          host_socket: operatorDaemon ? daemonSocket : join(dirname(daemonSocket), "i-0123456789abcdef.sock"),
          host_instance: "generation-1",
        },
      })
      createThreadComponent({
        host: offlineHost(),
        stateDirectory: join(w.h.agentDir, "state"),
        agentDir: () => w.h.agentDir,
        store: w.store,
        callerSessionId: () => "dur-sender",
        wake: { ...w.options },
      }).register(pi as never, context() as never)
      await import("#omo-wake-runtime")
      await w.latch.running?.get(w.h.agentDir)?.ready
      expect(w.latch.running?.has(w.h.agentDir) ?? false).toBe(operatorDaemon)
      expect(service.calls.filter((call) => call.type === "deliveries.serve")).toEqual(
        operatorDaemon ? [expect.objectContaining({ agent_dir: w.h.agentDir })] : [],
      )
    },
  )

  // The carrier is the process's, latched per agent directory; the component of the session that started it opens a
  // store of its own and disposes it at that session's shutdown. A carrier that borrowed that store would answer every
  // later wake with "the gateway store is disposed" for the rest of the process - a session host's whole life.
  test("#given the session that started the process's carrier has ended #when a later session of the same process names a session that is not running #then the carrier still opens it", async () => {
    const w = await wire(
      { ...ENGINE_AT_MINIMUM, loadConfig: () => ({ config: { session_wake: { same_device: true } } }) },
      process.cwd(),
      { sessionStores: true },
    )
    const first = await w.start()
    await first.dispatch("session_shutdown", { type: "session_shutdown" }, { mode: "tui", agentDir: w.h.agentDir })
    const second = await w.start()
    expect(w.latch.running?.size).toBe(1)
    const woken = w.woken()
    expect(await w.send(second, "after the first session ended")).toMatchObject({
      kind: "ok",
      delivery: { kind: "follow_up", waiting_on: { kind: "wake" } },
    })
    expect(await woken).toMatchObject({ kind: "open" })
    expect(opens(w.fake)).toEqual([expect.objectContaining({ sessionPath: w.path })])
    // Each component opened its own store; the second closes at its shutdown too, so no handle holds the agent dir open.
    await second.dispatch("session_shutdown", { type: "session_shutdown" }, { mode: "tui", agentDir: w.h.agentDir })
  })

  test.each([
    ["CI", { CI: "1" }],
    ["a task child", { OMO_SENPI_TASK_RPC_CHILD: "1" }],
  ])(
    "#given %s #when its thread_send names a session that is not running #then no carrier starts and the answer says the wake is unavailable",
    async (_what, env) => {
      const w = await wire({
        ...ENGINE_AT_MINIMUM,
        env,
        loadConfig: () => ({ config: { session_wake: { same_device: true } } }),
      })
      const pi = await w.start()
      expect(w.latch.running?.size ?? 0).toBe(0)
      expect(await w.send(pi, "nobody carries this")).toMatchObject({
        kind: "ok",
        delivery: { kind: "queued_offline", reason: "wake_unavailable" },
      })
      expect(opens(w.fake)).toEqual([])
    },
  )

  // The MEDIUM of the #13455 review: the same engine minimum the delivery consumer reads (A8.1) gates the carrier's
  // opens too. Below it a wake never opens a session, so the sender's answer is the pre-wake one.
  test("#given an engine below the wake minimum #when its thread_send names a session that is not running #then no carrier starts and the answer says the wake is unavailable", async () => {
    const w = await wire({
      engineVersion: "2026.11.13",
      minimumEngine: "2026.12.1",
      loadConfig: () => ({ config: { session_wake: { same_device: true } } }),
    })
    const pi = await w.start()
    expect(w.latch.running?.size ?? 0).toBe(0)
    expect(await w.send(pi, "an older engine carries no wake")).toMatchObject({
      kind: "ok",
      delivery: { kind: "queued_offline", reason: "wake_unavailable" },
    })
    expect(opens(w.fake)).toEqual([])
  })

  test("#given a session_start whose engine mode is neither tui nor rpc #when the component registers #then no carrier starts", async () => {
    const w = await wire(ENGINE_AT_MINIMUM)
    const pi = new FakeExtensionAPI()
    pi.cwd = process.cwd()
    createThreadComponent({
      host: offlineHost(),
      stateDirectory: join(w.h.agentDir, "state"),
      agentDir: () => w.h.agentDir,
      store: w.store,
      callerSessionId: () => "dur-sender",
      wake: {
        env: {},
        latch: w.latch,
        store: w.store,
        ...ENGINE_AT_MINIMUM,
        connect: () => Promise.reject(new Error("no carrier may open a session")),
        schedule: () => () => undefined,
      },
    }).register(pi as never, context() as never)
    await pi.dispatch("session_start", { type: "session_start" }, { mode: "child", agentDir: w.h.agentDir })
    expect(w.latch.running?.size ?? 0).toBe(0)
  })

  // The LOW of the #13455 review: `session_wake.same_device` is read for the TARGET session's cwd (its project's
  // configuration), never the first registering session's workspace root.
  test("#given the target session's project turns same_device on and the sender's project does not #when a send names it #then the wake is read for the target session's cwd and the carrier opens it", async () => {
    // A different directory of the caller's own worktree, so the send stays inside the caller's workspace scope while
    // naming a cwd whose omo configuration differs from the sender's.
    const targetCwd = join(process.cwd(), "test-support")
    const w = await wire(
      {
        ...ENGINE_AT_MINIMUM,
        loadConfig: ({ cwd }) => ({ config: cwd === targetCwd ? { session_wake: { same_device: true } } : {} }),
      },
      targetCwd,
    )
    const pi = await w.start()
    const woken = w.woken()
    expect(await w.send(pi, "your project asked for this")).toMatchObject({
      kind: "ok",
      delivery: { kind: "follow_up", waiting_on: { kind: "wake" } },
    })
    expect(await woken).toMatchObject({ kind: "open" })
    expect(opens(w.fake)).toHaveLength(1)
  })

  test("#given an empty wake table #when the component starts on an engine at the minimum #then the carrier arms no sweep timer and opens no session", async () => {
    const w = await wire({ ...ENGINE_AT_MINIMUM, deliveries: async () => undefined })
    await w.start()
    expect(w.latch.running?.size).toBe(1)
    expect(w.scheduled).toEqual([])
    expect(opens(w.fake)).toEqual([])
  })
})

/** senpi's published holder record of this process for the session file, as a standalone terminal. */
function writeStandaloneHolder(sessionFile: string, durableId: string, cwd: string): void {
  const directory = join(dirname(sessionFile), "session-holders", encodeURIComponent(durableId))
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, `${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      bootAtMs: 0,
      processStartedAtMs: Math.floor(Date.now() - process.uptime() * 1_000),
      cwd,
    }),
  )
}

// #17475: a resumed standalone foreground session holds the session file itself while its control endpoint registers.
// Its queued deliveries belong to its own drain, which admits them in one steer-all pass; the process's carrier must
// never open a host for that session (the opening lease would gate the drain through A3.1.5 and split the recovery).
describe("a standalone foreground resume with its own queued deliveries", () => {
  test("#given a resumed foreground session whose control endpoint is still registering #when its carrier sweeps and the registration settles #then no host is opened and its own drain admits all eight deliveries in one pass", async () => {
    const deliveries = Array.from({ length: 8 }, (_, index) => `QA-TOKEN-peer${index + 1} report validation progress`)
    const targetCwd = process.cwd()
    let hostEnsures = 0
    const w = await wire(
      {
        ...ENGINE_AT_MINIMUM,
        loadConfig: () => ({ config: {} }),
        ensureHost: async () => {
          hostEnsures += 1
        },
      },
      targetCwd,
    )
    w.h.phantom(TARGET)
    const sender = w.h.session("row-sender")
    for (const text of deliveries) {
      const sent = await sender.engine.deliver({
        sender: { kind: "session", durable_id: "row-sender" },
        target: TARGET,
        text,
      })
      if (sent.kind !== "ok") throw new Error(`a queued delivery answered ${sent.kind}`)
    }
    const queued = await w.store.list({ target_durable_id: TARGET })
    expect(queued).toHaveLength(8)
    expect((await w.store.woken.request({ durable_id: TARGET, session_file: w.path })).kind).toBe("requested")
    writeStandaloneHolder(w.path, TARGET, targetCwd)

    const runtime = new FakeSessionRuntime(w.path, TARGET, targetCwd, { reopen: true })
    let capturedResolve: ((drain: RegisterControlEndpointOptions["drain"]) => void) | undefined
    const drainCaptured = new Promise<RegisterControlEndpointOptions["drain"]>((resolve) => {
      capturedResolve = resolve
    })
    let releaseRegistration: (() => void) | undefined
    const registrationGate = new Promise<void>((resolve) => {
      releaseRegistration = resolve
    })
    const control: SessionControlActionsPort = {
      persistHeaderNow: async () => undefined,
      registerControlEndpoint: async (options) => {
        capturedResolve?.(options.drain)
        await registrationGate
        return {
          status: "registered",
          socket: join(w.h.agentDir, "t-0123456789abcdef.sock"),
          dispose: async () => undefined,
        }
      },
      admissionGate: () => runtime.admissionGate(),
      admitExternalMessage: (input) => runtime.admitExternalMessage(input),
      listAdmittedDeliveries: () => runtime.listAdmittedDeliveries(),
      reserveTurnsThrough: runtime.reserveTurnsThrough,
      restoreTurnEpoch: runtime.restoreTurnEpoch,
    }
    await w.start(new FakeExtensionAPI(), {
      sessionControl: control,
      sessionCtx: {
        mode: "tui",
        cwd: targetCwd,
        isIdle: () => true,
        sessionManager: { getSessionId: () => TARGET, getSessionFile: () => w.path },
      },
    })
    const running = w.latch.running?.get(w.h.agentDir)
    if (running === undefined) throw new Error("the carrier did not start")

    // The explicit wake queues behind the carrier's startup sweep; both must leave the request to this session's drain.
    const held = w.woken()
    await running.wake(TARGET)
    expect(await held).toEqual({ kind: "busy", code: "foreground_holder" })
    expect(opens(w.fake)).toEqual([])
    expect(hostEnsures).toBe(0)
    expect(await w.store.woken.list()).toMatchObject([{ durable_id: TARGET, state: "requested" }])

    // senpi requests the inbox pass as it registers the endpoint; the pass waits for the recorded incarnation.
    const pass = (await drainCaptured)({ type: "session_control_wake", reason: "inbox", reasons: ["inbox"] })
    releaseRegistration?.()
    expect((await pass)?.admitted).toHaveLength(8)
    expect(runtime.enqueueCalls.filter((call) => call.lane === "start")).toHaveLength(1)
    expect(runtime.enqueueCalls.map((call) => call.delivery_id).sort()).toEqual(
      queued.map((row) => row.delivery_id).sort(),
    )
    expect(opens(w.fake)).toEqual([])
    expect(hostEnsures).toBe(0)

    // The drain admitted every row; the wake after it finds nothing queued and ends the request without opening.
    const settled = w.woken()
    await running.wake(TARGET)
    expect(await settled).toEqual({ kind: "nothing_queued" })
    expect(opens(w.fake)).toEqual([])
    expect(await w.store.woken.list()).toEqual([])
  })
})

describe("the delivery consumer through the registered thread component", () => {
  const consumerWake = (
    service: FakeDeliveryService,
    engine: { readonly version: string; readonly minimum: string | null },
  ) => ({
    deliveries: async () => service.port,
    engineVersion: engine.version,
    minimumEngine: engine.minimum,
  })

  test("#given an engine at the wake minimum and a device service that serves deliveries #when another device hands a delivery for a session that is not running #then the carrier opens it and its drain admits the delivery once", async () => {
    const service = createFakeDeliveryService({ admitted: true })
    service.ackServe({ wake: true })
    const w = await wire(consumerWake(service, { version: "2026.12.1", minimum: "2026.12.1" }))
    await w.start()
    expect(service.calls[0]).toEqual({ type: "deliveries.serve", agent_dir: w.h.agentDir, v: 1 })
    const woken = w.woken()
    const answer = await service.inbound({
      command_id: "c-1",
      sender_device: "device-b",
      durable_id: TARGET,
      record: inboundRecord("d-from-b"),
    })
    expect(answer.data).toMatchObject({ kind: "queued" })
    expect(await woken).toMatchObject({ kind: "open" })
    expect(opens(w.fake)).toEqual([expect.objectContaining({ sessionPath: w.path })])
    const running = w.latch.running?.get(w.h.agentDir)
    const [row] = await w.store.list({ target_durable_id: TARGET })
    const ledger = row?.ledger_id ?? ""
    expect(ledger).toBe("device:device-b/d-from-b")
    expect(await drainWoken(w.store, w.path, running?.admitIntake)).toEqual([ledger])
    expect(service.calls).toContainEqual({ type: "peer.admitted", device: "device-b" })
  })

  test("#given a serving consumer whose device service names no wake switch #when another device hands a delivery for a session that is not running #then the carrier opens it all the same", async () => {
    const service = createFakeDeliveryService({ admitted: true })
    service.ackServe({})
    const w = await wire(consumerWake(service, { version: "2026.12.1", minimum: "2026.12.1" }))
    await w.start()
    const woken = w.woken()
    const answer = await service.inbound({
      command_id: "c-2",
      sender_device: "device-b",
      durable_id: TARGET,
      record: inboundRecord("d-no-switch"),
    })
    expect(answer.data).toMatchObject({ kind: "queued" })
    expect(await woken).toMatchObject({ kind: "open" })
    expect(opens(w.fake)).toEqual([expect.objectContaining({ sessionPath: w.path })])
  })

  // #13456's LOW 1: a remote row the consumer's own STARTUP pending sweep wakes must read the carrier's gate as on.
  test("#given a queued row from another device waiting before the engine starts #when the consumer's startup pending sweep wakes it #then the carrier opens it at once", async () => {
    const service = createFakeDeliveryService({ admitted: true })
    service.ackServe({ wake: true })
    const w = await wire(consumerWake(service, { version: "2026.12.1", minimum: "2026.12.1" }))
    expect(
      (
        await w.store.intake({
          now: w.h.clock.now,
          attested_device: "device-b",
          record: {
            sessionId: TARGET,
            deliveryId: "d-early",
            text: "OMO_GATEWAY v=1\nsource=peer_agent\nd-early",
            displayText: "d-early",
            sender: { kind: "agent", session_id: "sender-on-b" },
            deliverAs: "followUp",
            chainCount: 1,
          },
          provenance: { workspace: "remote", project: "remote" },
          target_session_kind: "interactive",
        })
      ).kind,
    ).toBe("queued")
    const woken = w.woken()
    await w.start()
    expect(await woken).toMatchObject({ kind: "open" })
    expect(opens(w.fake)).toHaveLength(1)
  })

  // #14335: after a host restart the omo host's own consumer start sweeps a parked session whose queued row came from
  // another device. The carrier opens it on this same host, and the host answers `wake` only once the session's drain
  // pass has ended (senpi). That drain asks this process whether the sender is admitted; the answer must not wait for
  // the consumer start that is itself waiting on this wake.
  test("#given a queued row from another device and a host that answers wake after the woken session's drain #when the consumer's startup pending sweep wakes it #then the drain admits the row and the wake answers without waiting for its own sweep", async () => {
    const service = createFakeDeliveryService({ admitted: true })
    service.ackServe({ wake: true })
    let wakePass: ((path: string) => Promise<readonly string[]>) | undefined
    const w = await wire(consumerWake(service, { version: "2026.12.1", minimum: "2026.12.1" }), process.cwd(), {
      engine: {
        wakePass: (path) => {
          if (wakePass === undefined) throw new Error("wake arrived before the test armed its drain")
          return wakePass(path)
        },
      },
    })
    wakePass = (path) =>
      drainWoken(
        w.store,
        path,
        processIntakeAdmission(w.options, () => w.h.agentDir),
      )
    const intake = await w.store.intake({
      now: w.h.clock.now,
      attested_device: "device-b",
      record: {
        sessionId: TARGET,
        deliveryId: "d-parked",
        text: "OMO_GATEWAY v=1\nsource=peer_agent\nd-parked",
        displayText: "d-parked",
        sender: { kind: "agent", session_id: "sender-on-b" },
        deliverAs: "followUp",
        chainCount: 1,
      },
      provenance: { workspace: "remote", project: "remote" },
      target_session_kind: "interactive",
    })
    if (intake.kind !== "queued") throw new Error(`the row was not queued: ${intake.kind}`)
    await w.store.intakeMarks.record({
      sender_device: "device-b",
      session_id: TARGET,
      command_id: "c-parked",
      ledger_id: intake.ledger_id,
    })
    const woken = w.woken()
    const started = w.start()
    expect(await woken).toMatchObject({ kind: "open" })
    await started
    const [row] = await w.store.list({ target_durable_id: TARGET })
    expect(row?.state).not.toBe("queued")
    expect(w.fake.frames.filter((frame) => frame.type === "wake")).toHaveLength(1)
  })

  // A8.1: below the engine release that drops a released session's retained record (senpi#6449), the consumer makes no
  // wake registration with the device service, and no carrier starts at all. The release cut just before it is below.
  test.each([
    ["the release before the shipped minimum", { version: "2026.11.15", minimum: undefined }],
    ["an engine below the minimum", { version: "2026.11.13", minimum: "2026.12.1" }],
    ["an engine that reports no version", { version: undefined, minimum: "2026.12.1" }],
  ])(
    "#given %s #when the component starts #then no carrier starts and no consumer declares itself",
    async (_what, engine) => {
      const service = createFakeDeliveryService({ admitted: true })
      const w = await wire({
        deliveries: async () => service.port,
        ...(engine.version === undefined ? {} : { engineVersion: engine.version }),
        ...(engine.minimum === undefined ? {} : { minimumEngine: engine.minimum }),
      })
      await w.start()
      expect(w.latch.running?.size ?? 0).toBe(0)
      expect(service.calls).toEqual([])
    },
  )
})
