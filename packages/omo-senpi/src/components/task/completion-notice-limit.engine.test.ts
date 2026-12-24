import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createCompletionNotifier, type TaskRecord } from "@oh-my-opencode/senpi-task"

import { removeTree } from "../../../../../test-support/remove-tree"
import { deliverItems } from "../../extension/deliver-items"
import { IdleInjectionCoordinator } from "../../extension/idle-injection-coordinator"
import { createRefusedBatches } from "../../extension/refused-batches"
import type { SenpiExtensionAPI } from "../../extension/types"
import {
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from "../../senpi-test-runtime"
import { createParentNotifier } from "./parent-notifier"

// #17834, on the real engine: a notice whose turn meets the usage limit stays in the engine's custody, so every plain
// re-send was one more copy in the conversation. The provider below refuses with a usage limit while `limited` is set.
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Provider = { limited: boolean; readonly requests: string[]; respond?: () => Promise<void>; readonly url: string }

function provider(): Provider {
  const requests: string[] = []
  const state: Provider = { limited: false, requests, url: "" }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const body = (await request.json()) as { readonly messages: unknown }
      requests.push(JSON.stringify(body.messages))
      await state.respond?.()
      if (state.limited)
        return Response.json(
          {
            error: {
              type: "usage_limit_reached",
              code: "usage_limit_reached",
              message: "You've hit your usage limit.",
            },
          },
          { status: 429 },
        )
      const base = { id: "c", object: "chat.completion.chunk", created: 0, model: "m" }
      const frames = [
        { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ack" }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ]
      return new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  cleanups.push(() => server.stop(true))
  return Object.assign(state, { url: `http://127.0.0.1:${server.port}/v1` })
}

function completed(taskId: string): TaskRecord {
  return {
    task_id: taskId,
    name: taskId,
    parent_session_id: "parent",
    root_session_id: "parent",
    depth: 1,
    execution_mode: "process",
    model: "m",
    status: "completed",
    residency_state: "persisted_only",
    created_at: "2026-12-24T01:00:00.000Z",
    updated_at: "2026-12-24T01:00:03.000Z",
    final_response: `RESULT-OF-${taskId}`,
    notify_on_terminal: true,
    notification: { run_epoch: 0, notified_epoch: -1 },
  }
}

/** The task records outlive a session, as they do on disk. */
function recordStore(records: readonly TaskRecord[]) {
  const byId = new Map(records.map((record) => [record.task_id, record]))
  return {
    load: (taskId: string) => byId.get(taskId) ?? null,
    list: () => ({ records: [...byId.values()], diagnostics: [] }),
    replace: (record: TaskRecord) => void byId.set(record.task_id, record),
    mutate: (taskId: string, mutation: (record: TaskRecord) => TaskRecord) => {
      const fresh = byId.get(taskId)
      if (fresh === undefined) return null
      const next = mutation(fresh)
      byId.set(taskId, next)
      return next
    },
    appendEvent: (taskId: string) => taskId,
  }
}

function timers() {
  const armed: Array<() => void> = []
  return {
    schedule: (run: () => void) => {
      armed.push(run)
      return () => void armed.splice(armed.indexOf(run) >>> 0, 1)
    },
    /** Runs what is armed now; a run may arm the next one. */
    async fire(): Promise<number> {
      const due = armed.splice(0)
      for (const run of due) run()
      await settle()
      return due.length
    },
  }
}

/** Lets the engine take, refuse or write what was just sent: it does so without a timer of its own. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 40; turn += 1) await new Promise((resolve) => setImmediate(resolve))
}

function newRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-notice-limit-")))
  cleanups.push(() => removeTree(root))
  return root
}

/** A parent session on the real engine with omo's own notice path: notifier, parent notifier, coordinator, items. */
async function parent(root: string, model: Provider, store: ReturnType<typeof recordStore>) {
  const agentDir = join(root, "agent")
  const sessions = join(root, "sessions")
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(sessions, { recursive: true })
  const settingsManager = SettingsManager.inMemory({ defaultProjectTrust: "always", enabledBuiltinExtensions: [] })
  const runtime = ModelRuntime.createSync({ modelsPath: null })
  const registry = new ModelRegistry(runtime)
  const signIn = () =>
    registry.registerProvider("limited", {
      api: "openai-completions",
      baseUrl: model.url,
      apiKey: "fixture-key",
      models: [
        {
          id: "m",
          name: "m",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 4096,
        },
      ],
    })
  signIn()
  const captured: { pi?: SenpiExtensionAPI } = {}
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [(api) => void (captured.pi = api as unknown as SenpiExtensionAPI)],
  })
  await loader.reload()
  const earlier = readdirSync(sessions).find((name) => name.endsWith(".jsonl"))
  const { session } = await createAgentSession({
    cwd: root,
    agentDir,
    settingsManager,
    modelRegistry: registry,
    model: registry.find("limited", "m"),
    thinkingLevel: "off",
    resourceLoader: loader,
    sessionManager:
      earlier === undefined ? SessionManager.create(root, sessions) : SessionManager.open(join(sessions, earlier)),
    autoTitleSessions: false,
    tools: [],
  })
  await session.bindExtensions({})
  const pi = captured.pi
  if (pi === undefined) throw new Error("the extension was not loaded")
  const retries = timers()
  /** What omo loads into the session, at its start and again after a reload. */
  const load = () => {
    const coordinator = new IdleInjectionCoordinator((message, options) =>
      deliverItems((native, delivery) => pi.sendMessage(native, delivery), { ...options, message }),
    )
    coordinator.refusedBatches = createRefusedBatches(pi, retries.schedule)
    const notifier = createCompletionNotifier({
      notifier: createParentNotifier(
        pi,
        coordinator,
        () => session.isStreaming,
        (taskIds, error) => notifier.recordDeliveryFailure({ taskIds, error }),
      ),
      store,
      schedule: retries.schedule,
      getCurrentSessionId: () => "parent",
    })
    return { coordinator, notifier }
  }
  let omo = load()
  let open = true
  const close = async () => {
    if (!open) return
    open = false
    await omo.coordinator.retire()
    session.dispose()
    await session.whenToolChildClosed()
  }
  cleanups.push(close)
  return {
    session,
    retries,
    signIn: async () => {
      signIn()
      await runtime.refresh({ allowNetwork: false })
    },
    signOut: async () => {
      registry.unregisterProvider("limited")
      await runtime.refresh({ allowNetwork: false })
    },
    queued: () => session.agent.peekQueuedMessages({ all: true }).length,
    close,
    /** What session_shutdown does on a reload: the engine session goes on. */
    retire: () => omo.coordinator.retire(),
    /** The runtime a reload puts in place of the retired one; it asks for the notices still owed. */
    loadAgain: () => {
      omo = load()
      omo.notifier.reconcileUnnotifiedNotifications({ sessionId: "parent", parentState: { kind: "idle" } })
    },
    finish: (taskId: string) => {
      const record = store.load(taskId)
      if (record === null) throw new Error(`no record ${taskId}`)
      omo.notifier.notifyTerminal({ record, parentState: { kind: "idle" }, runInBackground: true })
    },
    reconcile: () =>
      omo.notifier.reconcileUnnotifiedNotifications({ sessionId: "parent", parentState: { kind: "idle" } }),
  }
}

const copies = (request: string | undefined, taskId: string): number =>
  (request ?? "").split(`RESULT-OF-${taskId}`).length - 1

async function reachLimit(parentSession: Awaited<ReturnType<typeof parent>>, model: Provider): Promise<void> {
  await parentSession.session.prompt("hello")
  model.limited = true
  await parentSession.session.prompt("this one meets the limit").catch(() => undefined)
}

describe("a finished task's notice at the usage limit (#17834)", () => {
  test("#given the limit refuses the notice's turn #when it is retried until nothing is armed #then the next answer after the limit holds it exactly once", async () => {
    const model = provider()
    const world = await parent(newRoot(), model, recordStore([completed("st_1")]))
    await reachLimit(world, model)

    world.finish("st_1")
    await settle()
    let rounds = 0
    while ((await world.retries.fire()) > 0 && rounds < 30) rounds += 1
    model.limited = false
    await world.session.prompt("the limit is over")
    await world.session.waitForIdle()

    expect(rounds).toBeLessThanOrEqual(8)
    expect(copies(model.requests.at(-1), "st_1")).toBe(1)
  })

  test("#given the limit refuses the notice's turn #when the session ends and is opened again #then the notice comes exactly once", async () => {
    const model = provider()
    const root = newRoot()
    const store = recordStore([completed("st_1")])
    const first = await parent(root, model, store)
    await reachLimit(first, model)
    first.finish("st_1")
    await settle()
    for (let round = 0; round < 3; round += 1) await first.retries.fire()
    await first.close()

    model.limited = false
    const second = await parent(root, model, store)
    second.reconcile()
    await settle()
    await second.session.prompt("back again")
    await second.session.waitForIdle()

    expect(copies(model.requests.at(-1), "st_1")).toBe(1)
  })

  test.each([
    ["before the first retry", 0, true],
    ["after a retry joined it, in the tick the session ends", 1, false],
  ])(
    "#given the limit refuses the notice's turn #when the queue is cleared %s and the session is opened again #then the notice still comes once",
    async (_when, retries, answered) => {
      const model = provider()
      const root = newRoot()
      const store = recordStore([completed("st_1")])
      const first = await parent(root, model, store)
      await reachLimit(first, model)
      first.finish("st_1")
      await settle()
      for (let round = 0; round < retries; round += 1) await first.retries.fire()
      first.session.clearQueue()
      if (answered) await settle()
      await first.close()

      model.limited = false
      const second = await parent(root, model, store)
      second.reconcile()
      await settle()
      await second.session.prompt("back again")
      await second.session.waitForIdle()

      expect(copies(model.requests.at(-1), "st_1")).toBe(1)
    },
  )

  test.each([
    ["a second time, after the retry met the limit again", false],
    ["after a reload took the batch from the runtime that sent it", true],
  ])(
    "#given the limit refuses the notice's turn #when the queue is cleared %s and the session is opened again #then the notice still comes once",
    async (_when, reloaded) => {
      const model = provider()
      const root = newRoot()
      const store = recordStore([completed("st_1")])
      const first = await parent(root, model, store)
      await reachLimit(first, model)
      first.finish("st_1")
      await settle()
      if (reloaded) await first.retire()
      else {
        first.session.clearQueue()
        await settle()
        await first.retries.fire()
      }
      first.session.clearQueue()
      await settle()
      await first.close()

      model.limited = false
      const second = await parent(root, model, store)
      second.reconcile()
      await settle()
      await second.session.prompt("back again")
      await second.session.waitForIdle()

      expect(copies(model.requests.at(-1), "st_1")).toBe(1)
    },
  )

  // The engine queues a notice whatever refused its turn, and it holds a re-send it has not answered yet (#17884).
  test("#given the parent's sign-in refuses the notice's turn #when omo is reloaded #then the notice comes once", async () => {
    const model = provider()
    const world = await parent(newRoot(), model, recordStore([completed("st_1")]))
    await world.session.prompt("hello")
    await world.signOut()
    const asked = model.requests.length
    world.finish("st_1")
    await settle()
    expect([model.requests.length - asked, world.queued()]).toEqual([0, 1])

    await world.retire()
    world.loadAgain()
    await settle()
    await world.signIn()
    await world.session.prompt("signed in again")
    await world.session.waitForIdle()

    expect(copies(model.requests.at(-1), "st_1")).toBe(1)
  })

  test("#given a cleared notice was sent again into a running turn #when omo is reloaded before the turn takes it #then the notice comes once", async () => {
    const model = provider()
    const world = await parent(newRoot(), model, recordStore([completed("st_1")]))
    await world.session.prompt("hello")
    const answering = Promise.withResolvers<void>()
    const asked = Promise.withResolvers<void>()
    model.respond = async () => {
      asked.resolve()
      await answering.promise
    }
    const turn = world.session.prompt("a long turn")
    await asked.promise
    world.finish("st_1")
    await settle()
    world.session.clearQueue()
    await settle()
    await world.retries.fire()

    await world.retire()
    world.loadAgain()
    await settle()
    model.respond = undefined
    answering.resolve()
    await turn
    await world.session.waitForIdle()

    expect(copies(model.requests.at(-1), "st_1")).toBe(1)
  })

  test("#given the notice waits in the queue of a running turn #when the queue is cleared #then the retry delivers it exactly once", async () => {
    const model = provider()
    const world = await parent(newRoot(), model, recordStore([completed("st_1")]))
    await world.session.prompt("hello")
    const answering = Promise.withResolvers<void>()
    const asked = Promise.withResolvers<void>()
    model.respond = async () => {
      asked.resolve()
      await answering.promise
    }
    const run = world.session.prompt("a long turn")
    await asked.promise

    world.finish("st_1")
    await settle()
    world.session.clearQueue()
    await settle()
    answering.resolve()
    model.respond = undefined
    await run
    await world.retries.fire()
    await world.session.waitForIdle()

    expect(copies(model.requests.at(-1), "st_1")).toBe(1)
  })

  test("#given two tasks end together at the limit #when the limit is over #then each notice is there exactly once", async () => {
    const model = provider()
    const world = await parent(newRoot(), model, recordStore([completed("st_1"), completed("st_2")]))
    await reachLimit(world, model)

    world.finish("st_1")
    world.finish("st_2")
    await settle()
    for (let round = 0; round < 10; round += 1) await world.retries.fire()
    model.limited = false
    await world.session.prompt("the limit is over")
    await world.session.waitForIdle()

    expect([copies(model.requests.at(-1), "st_1"), copies(model.requests.at(-1), "st_2")]).toEqual([1, 1])
  })

  test("#given no limit and an idle parent #when two tasks end together #then both notices cost one model request", async () => {
    const model = provider()
    const world = await parent(newRoot(), model, recordStore([completed("st_1"), completed("st_2")]))
    await world.session.prompt("hello")
    const before = model.requests.length

    world.finish("st_1")
    world.finish("st_2")
    await settle()
    await world.session.waitForIdle()

    expect(model.requests.length - before).toBe(1)
    expect([copies(model.requests.at(-1), "st_1"), copies(model.requests.at(-1), "st_2")]).toEqual([1, 1])
  })
})
