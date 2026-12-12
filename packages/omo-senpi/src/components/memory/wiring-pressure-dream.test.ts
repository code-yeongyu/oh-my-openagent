import { afterEach, describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildIdentityPaths, GitMemoryRepo, InFlightReads } from "@oh-my-opencode/memory-core"
import type { SettleObserver } from "../../extension/types"
import type { MemoryIdentityRuntime } from "./identity-runtime"
import { createMemoryIdentityContext } from "./context"
import { MemoryFakeExtensionAPI, componentContext, loadedMemoryConfig, memorySettings } from "./memory.test-support"
import { rmWhenReleased } from "./teardown.test-support"
import { createMemoryWiring } from "./wiring"
import { awaitWithinTestBudget, remainingTestTime, useTestTimeout } from "../../../../../test-support/test-deadline"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rmWhenReleased(root)
})

describe("memory pressure dream wiring", () => {
  test("#given committed system memory above pressure #when the first accepted turn settles #then one pressure dream launches after input and never before it", async () => {
    useTestTimeout(30_000)
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-pressure-dream-wiring-")))
    roots.push(root)
    const identityName = "pressure-dream-agent"
    const paths = buildIdentityPaths(root, identityName)
    const repo = new GitMemoryRepo({ dir: paths.repo, agentId: identityName })
    await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: "P".repeat(320) }] })
    const identity = createMemoryIdentityContext({
      identity: identityName,
      identityPaths: paths,
      binding: { identity: identityName, repoPathHash: "hash", boundAt: 1 },
    })
    const sessionId = "session-pressure-dream"
    const reservationAttempts: unknown[] = []
    let advisoryObserved!: () => void
    let reservationObserved!: () => void
    const advisory = new Promise<void>((resolve) => {
      advisoryObserved = resolve
    })
    const reservation = new Promise<void>((resolve) => {
      reservationObserved = resolve
    })
    const runtime = {
      reconcile: async () => {},
      store: {
        readState: async () => ({}),
        tryReserve: async (request: unknown) => {
          reservationAttempts.push(request)
          reservationObserved()
          return {
            status: "pending",
            run: { runId: "run-pressure", request },
          }
        },
      },
      launch: () => {},
    } as unknown as MemoryIdentityRuntime
    const wiring = createMemoryWiring({
      sessions: new Map([[sessionId, { context: identity }]]),
      loadConfig: () => loadedMemoryConfig(memorySettings({ compile_warn_tokens: 50 })),
      cwd: () => root,
      env: {},
      createRuntime: () => runtime,
    })
    const pi = new MemoryFakeExtensionAPI()
    wiring.registerStatic(pi, componentContext())
    const eventCtx = {
      sessionManager: { getSessionId: () => sessionId, getEntryCount: () => [].length, getEntries: async () => [] },
      ui: {
        setStatus: () => {},
        notify: () => {
          advisoryObserved()
        },
      },
    }
    let advisoryTimeout: ReturnType<typeof setTimeout> | undefined
    const boundedAdvisory = Promise.race([
      advisory,
      new Promise<never>((_resolve, reject) => {
        advisoryTimeout = setTimeout(() => reject(new Error("pressure advisory was not observed")), remainingTestTime())
      }),
    ])

    try {
      await wiring.afterBind(pi, sessionId, identity, eventCtx)
      await boundedAdvisory
    } finally {
      if (advisoryTimeout !== undefined) clearTimeout(advisoryTimeout)
    }
    expect(reservationAttempts).toEqual([])

    let reservationTimeout: ReturnType<typeof setTimeout> | undefined
    const boundedReservation = Promise.race([
      reservation,
      new Promise<never>((_resolve, reject) => {
        reservationTimeout = setTimeout(
          () => reject(new Error("pressure reservation was not observed after accepted input")),
          remainingTestTime(),
        )
      }),
    ])
    try {
      await pi.dispatch("input", { source: "rpc", inputId: "pressure-input", text: "Continue." }, eventCtx)
      await pi.dispatch("input_disposition", { inputId: "pressure-input", disposition: "started" }, eventCtx)
      await pi.dispatch("agent_settled", {}, eventCtx)
      await boundedReservation
    } finally {
      if (reservationTimeout !== undefined) clearTimeout(reservationTimeout)
    }

    expect(reservationAttempts).toEqual([
      {
        trigger: "dream",
        origin: "pressure",
        conversationIds: [],
        snapshots: [],
      },
    ])
    await wiring.onSessionShutdown({ reason: "reload", sessionId, deadlineAt: Date.now() + 10_000 })
  }, 30_000)

  test("#given system memory below pressure at bind #when a later commit pushes it past the target and a turn settles #then the settle requests a pressure dream (#15054)", async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-pressure-dream-settle-")))
    roots.push(root)
    const identityName = "pressure-settle-agent"
    const paths = buildIdentityPaths(root, identityName)
    const repo = new GitMemoryRepo({ dir: paths.repo, agentId: identityName })
    await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: "P".repeat(16) }] })
    const identity = createMemoryIdentityContext({
      identity: identityName,
      identityPaths: paths,
      binding: { identity: identityName, repoPathHash: "hash", boundAt: 1 },
    })
    const sessionId = "session-pressure-settle"
    const reservationAttempts: unknown[] = []
    let reservationObserved!: () => void
    const reservation = new Promise<void>((resolve) => {
      reservationObserved = resolve
    })
    const runtime = {
      reconcile: async () => {},
      store: {
        readState: async () => ({}),
        tryReserve: async (request: unknown) => {
          reservationAttempts.push(request)
          reservationObserved()
          return { status: "pending", run: { runId: "run-pressure-settle", request } }
        },
      },
      launch: () => {},
    } as unknown as MemoryIdentityRuntime
    const work = new InFlightReads()
    const wiring = createMemoryWiring({
      sessions: new Map([[sessionId, { context: identity }]]),
      loadConfig: () => loadedMemoryConfig(memorySettings({ compile_warn_tokens: 50 })),
      cwd: () => root,
      env: {},
      createRuntime: () => runtime,
      work,
    })
    const pi = new MemoryFakeExtensionAPI()
    wiring.registerStatic(pi, componentContext())
    const eventCtx = {
      sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
      ui: { setStatus: () => {}, notify: () => {} },
    }
    await wiring.afterBind(pi, sessionId, identity, eventCtx)
    await pi.dispatch("input", { source: "rpc", inputId: "below-input", text: "Continue." }, eventCtx)
    await pi.dispatch("input_disposition", { inputId: "below-input", disposition: "started" }, eventCtx)
    await pi.dispatch("agent_settled", {}, eventCtx)
    await work.settled()
    expect(reservationAttempts).toEqual([])

    await writeFile(join(paths.repo, "system", "learned.md"), `---\ndescription: Learned\n---\n${"L".repeat(320)}`)
    await repo.commitWrite(["system/learned.md"], "reflection grew system memory", {
      agentId: identityName,
      authorName: "Reflection Agent",
    })

    let reservationTimeout: ReturnType<typeof setTimeout> | undefined
    const boundedReservation = Promise.race([
      reservation,
      new Promise<never>((_resolve, reject) => {
        reservationTimeout = setTimeout(
          () => reject(new Error("no pressure reservation after system/ crossed the target")),
          remainingTestTime(),
        )
      }),
    ])
    try {
      await pi.dispatch("input", { source: "rpc", inputId: "above-input", text: "Continue." }, eventCtx)
      await pi.dispatch("input_disposition", { inputId: "above-input", disposition: "started" }, eventCtx)
      await pi.dispatch("agent_settled", {}, eventCtx)
      await boundedReservation
    } finally {
      if (reservationTimeout !== undefined) clearTimeout(reservationTimeout)
      await wiring.onSessionShutdown({ reason: "reload", sessionId, deadlineAt: Date.now() + 10_000 })
      await work.settled()
    }
    expect(reservationAttempts).toEqual([{ trigger: "dream", origin: "pressure", conversationIds: [], snapshots: [] }])
  })

  test("#given system memory above pressure #when the settle's reflection reconcile stalls past the settle budget #then the pressure dream is still requested (#15915)", async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-pressure-dream-stall-")))
    roots.push(root)
    const identityName = "pressure-stall-agent"
    const paths = buildIdentityPaths(root, identityName)
    const repo = new GitMemoryRepo({ dir: paths.repo, agentId: identityName })
    await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: "P".repeat(320) }] })
    const identity = createMemoryIdentityContext({
      identity: identityName,
      identityPaths: paths,
      binding: { identity: identityName, repoPathHash: "hash", boundAt: 1 },
    })
    const sessionId = "session-pressure-stall"
    const reconcileEntered = Promise.withResolvers<void>()
    // Never settles on its own and ignores the abort: the worst stall the settle budget must survive.
    const reconcileParked = Promise.withResolvers<void>()
    const reservation = Promise.withResolvers<unknown>()
    const runtime = {
      reconcile: () => {
        reconcileEntered.resolve()
        return reconcileParked.promise
      },
      store: {
        readState: async () => ({}),
        tryReserve: async (request: unknown) => {
          reservation.resolve(request)
          return { status: "pending", run: { runId: "run-pressure-stall", request } }
        },
      },
      launch: () => {},
    } as unknown as MemoryIdentityRuntime
    const work = new InFlightReads()
    const wiring = createMemoryWiring({
      sessions: new Map([[sessionId, { context: identity }]]),
      loadConfig: () => loadedMemoryConfig(memorySettings({ compile_warn_tokens: 50 })),
      cwd: () => root,
      env: {},
      createRuntime: () => runtime,
      work,
    })
    const pi = new MemoryFakeExtensionAPI()
    wiring.registerStatic(pi, componentContext())
    const eventCtx = {
      sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
      ui: { setStatus: () => {}, notify: () => {} },
    }
    // The host hands its settle observer to the handler; the fake's dispatch passes none, so call it directly.
    const settle = pi.handlers.find(
      (registration) =>
        registration.event === "agent_settled" &&
        (registration.options as { readonly hookLabel?: string } | undefined)?.hookLabel === "onSettled",
    )?.handler as ((payload: unknown, ctx: unknown, observer: SettleObserver) => unknown) | undefined
    if (settle === undefined) throw new Error("the memory onSettled handler is not registered")
    const budget = new AbortController()
    const observer = { signal: budget.signal, phase: () => budget.signal.throwIfAborted() }

    try {
      await wiring.afterBind(pi, sessionId, identity, eventCtx)
      await pi.dispatch("input", { source: "rpc", inputId: "stall-input", text: "Continue." }, eventCtx)
      await pi.dispatch("input_disposition", { inputId: "stall-input", disposition: "started" }, eventCtx)
      const settled = Promise.resolve(settle({}, eventCtx, observer)).catch((error: unknown) => error)
      await awaitWithinTestBudget(reconcileEntered.promise, "the settle's reflection reconcile to start")
      budget.abort(new DOMException("Settle observer budget exhausted", "TimeoutError"))

      expect(await awaitWithinTestBudget(reservation.promise, "a pressure dream request after the stall")).toEqual({
        trigger: "dream",
        origin: "pressure",
        conversationIds: [],
        snapshots: [],
      })
      // The reconcile runs detached from the settle (#12355), so the settle ends without waiting on it.
      expect(await awaitWithinTestBudget(settled, "the settle to end while its reconcile is parked")).toBeUndefined()
    } finally {
      reconcileParked.resolve()
      await wiring.onSessionShutdown({ reason: "reload", sessionId, deadlineAt: Date.now() + 10_000 })
      await work.settled()
    }
  })
})
