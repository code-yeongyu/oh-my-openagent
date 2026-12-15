import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { toSessionControlDrainResult, type GatewayEndpointPort } from "../adapter"
import { createInboxDrain, type InboxDrain } from "../drain"
import { createGatewayEngine, resolveFromEntries, type GatewayAddressEntry, type GatewayEngine } from "../engine"
import { createGatewayStore, type GatewayStore, type GatewayStoreOptions } from "../store"
import { FakeSessionRuntime } from "./fake-runtime"
import type { RemoteThreadSurface } from "../../remote/ports"
import { stampThisDevice } from "../../remote/this-device"

// Cross-version conformance runs select a real older facade, which starts its own older worker.
const storeFactory: typeof createGatewayStore =
  process.env.OMO_GATEWAY_TEST_STORE_MODULE === undefined
    ? createGatewayStore
    : ((await import(process.env.OMO_GATEWAY_TEST_STORE_MODULE)) as typeof import("../store")).createGatewayStore

export type HarnessSession = {
  readonly id: string
  readonly cwd: string
  readonly runtime: FakeSessionRuntime
  readonly store: GatewayStore
  readonly drain: InboxDrain
  readonly engine: GatewayEngine
  online: boolean
  /** False models a live session whose control endpoint never registered: its host answers a wake with nothing admitted. */
  drainRegistered: boolean
}

export type SessionOptions = {
  readonly cwd?: string
  readonly online?: boolean
  readonly drainRegistered?: boolean
  readonly name?: string
  readonly storeOptions?: Partial<GatewayStoreOptions>
}

export type GatewayHarness = {
  readonly agentDir: string
  readonly clock: { now: number }
  readonly wakes: { delivery_ids: readonly string[]; target: string }[]
  readonly session: (id: string, options?: SessionOptions) => HarnessSession
  readonly get: (id: string) => HarnessSession
  readonly store: (options?: Partial<GatewayStoreOptions>) => GatewayStore
  readonly engineFor: (store: GatewayStore, cwd?: string) => GatewayEngine
  readonly phantom: (id: string) => void
  readonly entries: () => readonly GatewayAddressEntry[]
  readonly quiesce: () => Promise<void>
  readonly dispose: () => Promise<void>
}

/**
 * Windows refuses to delete a file this process still holds open, so a handle left open under the fixture fails only
 * there (EBUSY, #14555). Where `/proc/self/fd` exists, fail the same way on the platform pull requests run on.
 */
export function assertNoOpenHandlesUnder(dir: string): void {
  const fdDir = "/proc/self/fd"
  if (!existsSync(fdDir)) return
  const held: string[] = []
  for (const fd of readdirSync(fdDir)) {
    let target: string
    try {
      target = readlinkSync(`${fdDir}/${fd}`)
    } catch {
      continue // the descriptor readdir itself used, or one closed since
    }
    if (target.startsWith(`${dir}/`)) held.push(target)
  }
  if (held.length > 0) throw new Error(`handles still open under ${dir}: ${held.join(", ")}`)
}

/** `remote`: the account surface whose device the senders stamp, through the same `stampThisDevice` every production sender uses (#13004). */
export function createGatewayHarness(
  options: { readonly startAt?: number; readonly remote?: RemoteThreadSurface } = {},
): GatewayHarness {
  const agentDir = realpathSync(mkdtempSync(join(tmpdir(), "omo-gateway-")))
  mkdirSync(join(agentDir, "sessions"), { recursive: true })
  const clock = { now: options.startAt ?? Date.UTC(2026, 8, 29, 0, 0, 0) }
  const now = () => clock.now
  const sessions = new Map<string, HarnessSession>()
  const phantoms = new Set<string>()
  const names = new Map<string, string>()
  const stores: GatewayStore[] = []
  const background = new Set<Promise<unknown>>()
  const wakes: { delivery_ids: readonly string[]; target: string }[] = []

  function track<T>(promise: Promise<T>): Promise<T> {
    background.add(promise)
    void promise.finally(() => background.delete(promise)).catch(() => undefined)
    return promise
  }

  function store(extra: Partial<GatewayStoreOptions> = {}): GatewayStore {
    const created = storeFactory({
      agentDir,
      now,
      ...extra,
    })
    stores.push(created)
    return created
  }

  function entries(): readonly GatewayAddressEntry[] {
    const offline = [...phantoms].map((id) => ({
      thread_id: id,
      name: id,
      status: "resumable" as const,
      cwd: agentDir,
      created_at: new Date(0).toISOString(),
      updated_at: new Date(0).toISOString(),
      endpoint: null,
      liveness: "dead" as const,
    }))
    return [
      ...offline,
      ...[...sessions.values()].map((session) => ({
        thread_id: session.id,
        name: names.get(session.id) ?? session.id,
        status: "live" as const,
        cwd: session.cwd,
        created_at: new Date(0).toISOString(),
        updated_at: new Date(0).toISOString(),
        endpoint: {
          kind: "tui" as const,
          socket: `fake:${session.id}`,
          routing_id: null,
          durable_session_id: session.id,
        },
        liveness: session.online ? ("routable" as const) : ("dead" as const),
      })),
    ]
  }

  function engineFor(target: GatewayStore, cwd: string = agentDir): GatewayEngine {
    return createGatewayEngine({
      store: target,
      endpoints,
      resolve: resolveFromEntries(entries, () => cwd),
      now,
      senderProvenance: () =>
        stampThisDevice(Promise.resolve({ workspace: "unclassified", project: "fixture" }), options.remote),
    })
  }

  const endpoints: GatewayEndpointPort = {
    wake: async (endpoint, deliveryIds) => {
      const target = sessions.get(endpoint.socket.slice("fake:".length))
      if (target === undefined || !target.online) throw new Error(`endpoint ${endpoint.socket} is unreachable`)
      wakes.push({ delivery_ids: deliveryIds, target: target.id })
      if (!target.drainRegistered) return { admitted: [] }
      return toSessionControlDrainResult(
        await track(target.drain.drain({ reason: "command", delivery_ids: deliveryIds })),
      )
    },
  }

  function session(id: string, sessionOptions: SessionOptions = {}): HarnessSession {
    const cwd = sessionOptions.cwd ?? agentDir
    const runtime = new FakeSessionRuntime(join(agentDir, "sessions", `${id}.jsonl`), id, cwd)
    const sessionStore = store(sessionOptions.storeOptions)
    const drain = createInboxDrain({
      store: sessionStore,
      runtime,
      durableId: id,
      sessionPath: () => runtime.sessionPath,
      now,
      // The harness's device service admits every sending device; a test of a refused or silent device builds its own drain.
      admitIntake: async () => "admitted",
    })
    const engine = engineFor(sessionStore, cwd)
    const created: HarnessSession = {
      id,
      cwd,
      runtime,
      store: sessionStore,
      drain,
      engine,
      online: sessionOptions.online ?? true,
      drainRegistered: sessionOptions.drainRegistered ?? true,
    }
    runtime.onEmitted(() => void track(drain.drain({ reason: "emitted" })))
    runtime.onIdle(() => void track(drain.drain({ reason: "idle" })))
    // As the thread component at `agent_start` (`noteTurnStarted`): a pass records the turn the run took.
    runtime.onTurnBegan(() => void track(drain.drain({ reason: "inbox" })))
    if (sessionOptions.name !== undefined) names.set(id, sessionOptions.name)
    sessions.set(id, created)
    return created
  }

  return {
    agentDir,
    clock,
    wakes,
    session,
    get: (id) => {
      const found = sessions.get(id)
      if (found === undefined) throw new Error(`no harness session ${id}`)
      return found
    },
    store,
    engineFor,
    phantom: (id) => {
      phantoms.add(id)
    },
    entries,
    quiesce: async () => {
      while (background.size > 0) await Promise.allSettled([...background])
    },
    dispose: async () => {
      for (const created of sessions.values()) created.drain.stop()
      while (background.size > 0) await Promise.allSettled([...background])
      await Promise.all(stores.map((created) => created.dispose()))
      assertNoOpenHandlesUnder(agentDir)
      rmSync(agentDir, { recursive: true, force: true })
    },
  }
}
