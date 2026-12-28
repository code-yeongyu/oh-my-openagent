import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PROJECTION_PIN_ENTRY_TYPE } from "./projection-pin"
import { rmEfaultTolerant } from "./teardown.test-support"

import { buildIdentityPaths, GitMemoryRepo, resolveMemoryIdentity } from "@oh-my-opencode/memory-core"
import type { MemoryIdentityRuntime, MemoryIdentityRuntimeDeps } from "./identity-runtime"

import { createMemoryIdentityContext, type MemoryIdentityContext } from "./context"
import { createMemoryComponent, ensureIdentityRuntimeDirs } from "./index"
import { MemoryFakeExtensionAPI, componentContext, loadedMemoryConfig, memorySettings } from "./memory.test-support"
import { MEMORY_STATUS_KEY, type MemoryStatusResult, type RefreshMemoryStatusInput } from "./status"
import { withinMs } from "./kibitzer/sidecar.test-support"
import { MEMORY_NOTICE_CUSTOM_TYPE, MEMORY_PRESSURE_METADATA_TOKEN } from "./prompt"
import { RECALL_CUSTOM_TYPE } from "./recall-wiring"
import { SESSION_SHUTDOWN_DRAIN_BUDGET_MS } from "./shutdown-drain"
import { createMemoryWiring } from "./wiring"
import { composeOmoSenpiExtension } from "../../extension/compose"
import type { SenpiModelPort } from "@oh-my-opencode/senpi-task"
import { remainingTestTime, useTestTimeout } from "../../../../../test-support/test-deadline"
import * as durability from "../../../../memory-core/src/journal/fsync"
const roots: string[] = []

// afterBind starts background git pipelines it never exposes a drain handle for
// (fire-and-forget refreshInitialStatus and the footer recompute parked in
// MemoryFooterLive.pending). Both spawn `git status` with cwd inside the temp root and can
// still be running when the awaited reservation resolves. POSIX unlinks a live cwd; Windows
// returns EBUSY for that child's whole lifetime, which on a loaded runner exceeds the 2s that
// maxRetries:10/retryDelay:200 buys. Wait for the handles to drain instead of guessing a
// bigger fixed budget.
const TEMP_ROOT_RELEASE_TIMEOUT_MS = 30_000
const TEMP_ROOT_RELEASE_POLL_MS = 50

async function removeWhenReleased(root: string): Promise<void> {
  const deadline = Date.now() + TEMP_ROOT_RELEASE_TIMEOUT_MS
  for (;;) {
    try {
      await rmEfaultTolerant(root, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY") || Date.now() >= deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, TEMP_ROOT_RELEASE_POLL_MS))
    }
  }
}

afterEach(async () => {
  for (const root of roots.splice(0)) await removeWhenReleased(root)
})

describe("memory pressure compile wiring", () => {
  test("#given a bound fixture repo below pressure #when a committed write crosses the threshold #then the next session's compile adds pressure metadata without truncating memory", async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-pressure-wiring-")))
    roots.push(root)
    const identity = "pressure-agent"
    const paths = buildIdentityPaths(root, identity)
    const header = "---\ndescription: Persona\n---\n"
    const repo = new GitMemoryRepo({ dir: paths.repo, agentId: identity })
    await repo.init({
      seedFiles: [{ relativePath: "system/persona.md", content: `${header}small\n` }],
    })
    const context = createMemoryIdentityContext({
      identity,
      identityPaths: paths,
      binding: { identity, repoPathHash: "hash", boundAt: 1 },
    })
    const pi = new MemoryFakeExtensionAPI()
    createMemoryWiring({
      sessions: new Map([
        ["session-pressure", { context }],
        ["session-pressure-next", { context }],
      ]),
      loadConfig: () => loadedMemoryConfig(memorySettings({ compile_warn_tokens: 100 })),
      cwd: () => root,
      env: {},
    }).registerStatic(pi, componentContext())

    const [below] = await pi.dispatch(
      "before_agent_start",
      { type: "before_agent_start", prompt: "continue", systemPrompt: "BASE" },
      sessionContext("session-pressure"),
    )
    const wrapper = "<self>\n<projection>$MEMORY_DIR/system/persona.md</projection>\n\n</self>"
    await writeFile(join(repo.dir, "system/persona.md"), `${header}${"Z".repeat(400 - Buffer.byteLength(wrapper))}`)
    await repo.commitWrite(["system/persona.md"], "grow system memory", {
      agentId: identity,
      authorName: "Pressure Agent",
    })
    // A running session keeps its pinned projection (#8470); the next session compiles the new commit.
    const [pressured] = await pi.dispatch(
      "before_agent_start",
      { type: "before_agent_start", prompt: "continue", systemPrompt: "BASE" },
      sessionContext("session-pressure-next"),
    )

    const belowPrompt = (below as { systemPrompt?: string } | undefined)?.systemPrompt ?? ""
    const pressuredPrompt = (pressured as { systemPrompt?: string } | undefined)?.systemPrompt ?? ""
    expect(belowPrompt).not.toContain(MEMORY_PRESSURE_METADATA_TOKEN)
    expect(pressuredPrompt).toContain("100/100")
    expect(pressuredPrompt).toContain("100%")
    expect(pressuredPrompt).toContain("Z".repeat(300))
  }, 30_000)
})

describe("memory recall wiring", () => {
  test("#given a bound session whose memory matches the turn #when before_agent_start dispatches #then no lexical recall message is injected and the projection still lands", async () => {
    // given
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-recall-wiring-")))
    roots.push(root)
    const identity = "recall-wiring-agent"
    const paths = buildIdentityPaths(root, identity)
    const repo = new GitMemoryRepo({ dir: paths.repo, agentId: identity })
    await repo.init({
      seedFiles: [
        { relativePath: "system/persona.md", content: "---\ndescription: Persona\n---\npersona\n" },
        {
          relativePath: "reference/kubernetes-rollouts.md",
          content: "---\ndescription: How we ship kubernetes rollouts\n---\nDrain kubernetes nodes before a rollout.\n",
        },
      ],
    })
    const context = createMemoryIdentityContext({
      identity,
      identityPaths: paths,
      binding: { identity, repoPathHash: "hash", boundAt: 1 },
    })
    const pi = new MemoryFakeExtensionAPI()
    createMemoryWiring({
      sessions: new Map([["session-recall", { context }]]),
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      cwd: () => root,
      env: {},
    }).registerStatic(pi, componentContext())

    // when
    const results = await pi.dispatch(
      "before_agent_start",
      { type: "before_agent_start", prompt: "continue", systemPrompt: "BASE" },
      sessionContext("session-recall", undefined, [
        {
          type: "message",
          id: "m1",
          message: { role: "user", content: [{ type: "text", text: "how do we handle kubernetes rollouts" }] },
        },
      ]),
    )

    // then
    const messages = results.filter(
      (result): result is { message?: { customType?: string; display?: boolean }; systemPrompt?: string } =>
        result !== undefined,
    )
    const recall = messages.find((result) => result.message?.customType === RECALL_CUSTOM_TYPE)
    const notice = messages.find((result) => result.message?.customType === MEMORY_NOTICE_CUSTOM_TYPE)
    const projection = messages.find((result) => result.systemPrompt !== undefined)
    expect(recall).toBeUndefined()
    // This branch never compacted and nothing else is volatile, so the projection carries no notice message.
    expect(notice).toBeUndefined()
    // The kibitzer prompt trigger may append its gate observability entry and the projection records its
    // session pin; nothing else may land.
    expect(
      pi.entries.filter(
        (entry) => entry.customType !== "omo-kibitzer:gate" && entry.customType !== PROJECTION_PIN_ENTRY_TYPE,
      ),
    ).toEqual([])
    expect(projection?.systemPrompt).toContain("persona")
  }, 30_000)
})

describe("memory footer wiring", () => {
  test("#given committed memory bound without a visible footer #when memory tools return #then only the first result shows relative age", async () => {
    const fixture = await createFixture()
    const pi = new MemoryFakeExtensionAPI()
    const statusCalls: Array<{ key: string; text: string | undefined }> = []
    createMemoryComponent({
      env: fixture.env,
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      refreshStatus: fakeRefreshMemoryStatus,
      resolveCwd: () => fixture.cwd,
    }).register(pi, componentContext())

    await pi.dispatch("session_start", { type: "session_start" }, sessionContext(fixture.sessionId))
    expect(statusCalls).toEqual([])

    const toolContext = sessionContext(fixture.sessionId, statusCalls)
    await pi.dispatch("tool_result", memoryResult("mcp_omo-memory_memory"), toolContext)
    await pi.dispatch("tool_result", memoryResult("read"), toolContext)

    expect(statusCalls).toHaveLength(1)
    expectRelativeStatus(statusCalls[0], fixture.identity)
    await pi.dispatch("session_shutdown", { type: "session_shutdown" }, toolContext)
    expect(statusCalls[1]).toEqual({ key: "memory", text: undefined })
  })

  test("#given a completed first-use attempt #when a new session starts #then the once-only footer gate resets", async () => {
    const fixture = await createFixture()
    const pi = new MemoryFakeExtensionAPI()
    const firstStatusCalls: Array<{ key: string; text: string | undefined }> = []
    createMemoryComponent({
      env: fixture.env,
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      refreshStatus: fakeRefreshMemoryStatus,
      resolveCwd: () => fixture.cwd,
    }).register(pi, componentContext())

    const first = sessionContext("session-first", firstStatusCalls)
    await pi.dispatch("session_start", { type: "session_start" }, sessionContext("session-first"))
    await pi.dispatch("tool_result", memoryResult("memory"), first)
    await pi.dispatch("session_shutdown", { type: "session_shutdown" }, first)
    expect(firstStatusCalls).toHaveLength(2)
    expectRelativeStatus(firstStatusCalls[0], fixture.identity)
    expect(firstStatusCalls[1]).toEqual({ key: "memory", text: undefined })

    const secondStatusCalls: Array<{ key: string; text: string | undefined }> = []
    const second = sessionContext("session-second", secondStatusCalls)
    await pi.dispatch("session_start", { type: "session_start" }, sessionContext("session-second"))
    await pi.dispatch("tool_result", memoryResult("memory"), second)

    expect(firstStatusCalls).toHaveLength(2)
    expect(secondStatusCalls).toHaveLength(1)
    expectRelativeStatus(secondStatusCalls[0], fixture.identity)
    await pi.dispatch("session_shutdown", { type: "session_shutdown" }, second)
  })

  test("#given bind reconciliation is pending #when a footer publishes #then bind completion does not erase it", async () => {
    const fixture = await createFixture()
    const pi = new MemoryFakeExtensionAPI()
    const statusCalls: Array<{ key: string; text: string | undefined }> = []
    const wiring = createMemoryWiring({
      sessions: new Map([[fixture.sessionId, { context: fixture.context, memoryStatusAttempted: false }]]),
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      cwd: () => fixture.cwd,
      env: fixture.env,
      refreshStatus: fakeRefreshMemoryStatus,
    })
    const eventCtx = sessionContext(fixture.sessionId, statusCalls, [{ type: "custom" }])

    wiring.clearStatus(eventCtx)
    const bindCompletion = wiring.afterBind(pi, fixture.sessionId, fixture.context, eventCtx)
    statusCalls.push({ key: "memory", text: `mem:${fixture.identity} 1m ago` })
    await bindCompletion

    expect(statusCalls).toEqual([
      { key: "memory", text: undefined },
      { key: "memory", text: `mem:${fixture.identity} 1m ago` },
    ])
  })

  test("#given a failed first memory result #when a later call succeeds #then the footer waits for success", async () => {
    const fixture = await createFixture()
    const pi = new MemoryFakeExtensionAPI()
    const statusCalls: Array<{ key: string; text: string | undefined }> = []
    createMemoryComponent({
      env: fixture.env,
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      refreshStatus: fakeRefreshMemoryStatus,
      resolveCwd: () => fixture.cwd,
    }).register(pi, componentContext())

    await pi.dispatch("session_start", { type: "session_start" }, sessionContext(fixture.sessionId))
    const toolContext = sessionContext(fixture.sessionId, statusCalls)
    await pi.dispatch("tool_result", memoryResult("memory", true), toolContext)
    expect(statusCalls).toEqual([])

    await pi.dispatch("tool_result", memoryResult("memory"), toolContext)
    expect(statusCalls).toHaveLength(1)
    expectRelativeStatus(statusCalls[0], fixture.identity)
    await pi.dispatch("session_shutdown", { type: "session_shutdown" }, toolContext)
  })
})

async function createFixture(): Promise<{
  readonly cwd: string
  readonly env: { readonly OMO_MEMORY_HOME: string }
  readonly context: MemoryIdentityContext
  readonly identity: string
  readonly sessionId: string
}> {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-footer-wiring-")))
  roots.push(root)
  const cwd = join(root, "project")
  const env = { OMO_MEMORY_HOME: join(root, "memory") }
  const identity = resolveMemoryIdentity("auto", cwd, env)
  const sessionId = "session-memory-footer"
  await ensureIdentityRuntimeDirs(identity.paths)
  await mkdir(join(identity.paths.transcripts, sessionId), { recursive: true })
  const context = createMemoryIdentityContext({
    identity: identity.id,
    identityPaths: identity.paths,
    binding: { identity: identity.id, repoPathHash: "hash", boundAt: 1 },
  })
  return { cwd, env, context, identity: identity.id, sessionId }
}

async function fakeRefreshMemoryStatus(input: RefreshMemoryStatusInput): Promise<MemoryStatusResult> {
  if (input.showFooter === false) {
    return { notified: false, footerShown: false }
  }
  input.ui.setStatus(MEMORY_STATUS_KEY, `mem:${input.context.identity} 1m ago`)
  return { notified: false, footerShown: true }
}

function memoryResult(toolName: string, isError = false): Record<string, unknown> {
  return {
    type: "tool_result",
    toolName,
    isError,
    input: {},
    content: [{ type: "text", text: "done" }],
  }
}

function sessionContext(
  sessionId: string,
  statusCalls?: Array<{ key: string; text: string | undefined }>,
  entries: readonly unknown[] = [],
) {
  return {
    sessionManager: {
      getBranch: async () => entries,
      getEntryCount: () => entries.length,
      getEntries: async () => entries,
      getSessionId: () => sessionId,
    },
    ui: {
      notify: () => {},
      ...(statusCalls === undefined
        ? {}
        : {
            setStatus: (key: string, text: string | undefined) => {
              statusCalls.push({ key, text })
            },
          }),
    },
  }
}

function expectRelativeStatus(call: { key: string; text: string | undefined } | undefined, identity: string): void {
  expect(call?.key).toBe("memory")
  expect(call?.text).toMatch(new RegExp(`^mem:${identity} (?:just now|[1-9]\\d*[mhd] ago)$`))
}

async function reflectionFixture(settings: ReturnType<typeof memorySettings> | undefined): Promise<{
  readonly pi: MemoryFakeExtensionAPI
  readonly evaluations: { count: number }
}> {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-wiring-")))
  roots.push(root)
  const identity = createMemoryIdentityContext({
    identity: "agent-test",
    identityPaths: buildIdentityPaths(root, "agent-test"),
    binding: { identity: "agent-test", repoPathHash: "hash", boundAt: 1 },
  })
  const sessions = new Map([["session-1", { context: identity }]])
  const evaluations = { count: 0 }
  const runtime = {
    store: {
      evaluate: async () => {
        evaluations.count += 1
        return null
      },
    },
    launch: () => {},
    reconcile: async () => {},
  } as unknown as MemoryIdentityRuntime
  const pi = new MemoryFakeExtensionAPI()
  createMemoryWiring({
    sessions,
    loadConfig: () =>
      settings === undefined ? { config: {}, diagnostics: [], layers: [], sources: [] } : loadedMemoryConfig(settings),
    cwd: () => root,
    env: {},
    createRuntime: () => runtime,
  }).registerStatic(pi, componentContext())
  await pi.dispatch(
    "input",
    { type: "input", source: "rpc", inputId: "first-real-input", text: "Work on this." },
    eventCtx,
  )
  await pi.dispatch(
    "input_disposition",
    { type: "input_disposition", inputId: "first-real-input", disposition: "started" },
    eventCtx,
  )
  return { pi, evaluations }
}

const eventCtx = {
  sessionManager: {
    getSessionId: () => "session-1",
    getEntryCount: () => [].length,
    getEntries: async () => [],
  },
}

test("#given a never-resolving reflection reconcile #when two turns settle #then neither waits on it, cancels it or starts another pass, and none starts after it finishes (#12355)", async () => {
  useTestTimeout(15_000)
  // given: the real memory wiring reaches its injected runtime, not a substitute settle handler.
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-settle-")))
  roots.push(root)
  const identity = createMemoryIdentityContext({
    identity: "settle-agent",
    identityPaths: buildIdentityPaths(root, "settle-agent"),
    binding: { identity: "settle-agent", repoPathHash: "hash", boundAt: 1 },
  })
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const passSignals: Array<AbortSignal | undefined> = []
  const passOptions: unknown[] = []
  const runtime = {
    // Ignores its abort: only the settle path itself may decide whether the turn end waits.
    reconcile: (signal?: AbortSignal, options?: unknown) => {
      passSignals.push(signal)
      passOptions.push(options)
      entered.resolve(undefined)
      return release.promise
    },
  } as unknown as MemoryIdentityRuntime
  const pi = new MemoryFakeExtensionAPI()
  const context = componentContext()
  await composeOmoSenpiExtension(
    [
      {
        name: "memory",
        register(api, ctx) {
          createMemoryWiring({
            sessions: new Map([["session-1", { context: identity }]]),
            loadConfig: () => loadedMemoryConfig(memorySettings()),
            cwd: () => root,
            env: {},
            logger: ctx.logger,
            createRuntime: () => runtime,
          }).registerStatic(api, ctx)
        },
      },
    ],
    { logger: context.logger },
  )(pi)
  await pi.dispatch("input", { source: "rpc", inputId: "accepted", text: "Work." }, eventCtx)
  await pi.dispatch("input_disposition", { inputId: "accepted", disposition: "started" }, eventCtx)
  let settled: Promise<unknown> = pi.dispatch("agent_settled", {}, eventCtx)
  try {
    // when: the watchdogs bound the assertions, never supply the completion under test.
    await withinMs(entered.promise, "memory reconciliation entered", remainingTestTime())
    await withinMs(settled, "first memory settle", remainingTestTime())
    await pi.dispatch("input", { source: "rpc", inputId: "accepted-2", text: "More." }, eventCtx)
    await pi.dispatch("input_disposition", { inputId: "accepted-2", disposition: "started" }, eventCtx)
    settled = pi.dispatch("agent_settled", {}, eventCtx)
    await withinMs(settled, "second memory settle", remainingTestTime())

    // then: no turn end stalled on the pass, the pass outlived both settles, and it was started once.
    expect(context.logs).not.toContainEqual(expect.objectContaining({ message: "extension_handler_stalled" }))
    expect(passSignals).toHaveLength(1)
    expect(passSignals[0]?.aborted).toBe(false)
    // The session pass is the incremental one: a turn with no run directory or reservation change returns at once.
    expect(passOptions).toEqual([expect.objectContaining({ skipUnchanged: true })])

    // when: the pass finishes, a later turn finds the session reconciled
    release.resolve(undefined)
    settled = pi.dispatch("agent_settled", {}, eventCtx)
    await withinMs(settled, "third memory settle", remainingTestTime())

    // then
    expect(passSignals).toHaveLength(1)
  } finally {
    release.resolve(undefined)
    await settled
    await pi.dispatch("session_shutdown", {})
  }
}, 15_000)

test("#given the session's reflection reconcile never settles #when the session shuts down #then the drain waits on that retired pass in its own reconcile-settle step (#12355)", async () => {
  // given: a pass started by the turn end that never finishes, so the drain's budget names the step that waits on it.
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-shutdown-reconcile-")))
  roots.push(root)
  const identity = createMemoryIdentityContext({
    identity: "shutdown-agent",
    identityPaths: buildIdentityPaths(root, "shutdown-agent"),
    binding: { identity: "shutdown-agent", repoPathHash: "hash", boundAt: 1 },
  })
  const entered = Promise.withResolvers<undefined>()
  const passSignals: AbortSignal[] = []
  const runtime = {
    reconcile: (signal: AbortSignal) => {
      passSignals.push(signal)
      entered.resolve(undefined)
      return new Promise<void>(() => undefined)
    },
  } as unknown as MemoryIdentityRuntime
  const pi = new MemoryFakeExtensionAPI()
  const context = componentContext()
  let wiring: ReturnType<typeof createMemoryWiring> | undefined
  await composeOmoSenpiExtension(
    [
      {
        name: "memory",
        register(api, ctx) {
          wiring = createMemoryWiring({
            sessions: new Map([["session-1", { context: identity }]]),
            loadConfig: () => loadedMemoryConfig(memorySettings()),
            cwd: () => root,
            env: {},
            logger: ctx.logger,
            createRuntime: () => runtime,
          })
          wiring.registerStatic(api, ctx)
        },
      },
    ],
    { logger: context.logger },
  )(pi)
  await pi.dispatch("input", { source: "rpc", inputId: "accepted", text: "Work." }, eventCtx)
  await pi.dispatch("input_disposition", { inputId: "accepted", disposition: "started" }, eventCtx)
  await withinMs(pi.dispatch("agent_settled", {}, eventCtx), "memory settle", remainingTestTime())
  await withinMs(entered.promise, "memory reconciliation entered", remainingTestTime())

  // when: the component's session_shutdown handler calls this with the drain's own deadline.
  await withinMs(
    wiring?.onSessionShutdown({
      eventCtx,
      reason: "quit",
      sessionId: "session-1",
      deadlineAt: Date.now() + SESSION_SHUTDOWN_DRAIN_BUDGET_MS,
    }) ?? Promise.reject(new Error("the memory wiring was never registered")),
    "memory shutdown",
    remainingTestTime(),
  )

  // then: shutdown cancelled the pass and spent the drain budget waiting on it in reconcile-settle, before any later
  // step; a drain that no longer awaits the retired pass would only reach it in memory-work-settle.
  expect(passSignals).toHaveLength(1)
  expect(passSignals[0]?.aborted).toBe(true)
  const budgetSteps = context.logs
    .filter((log) => log.message === "memory shutdown drain hit its budget")
    .map((log) => (log.details as { step?: string } | undefined)?.step)
  expect(budgetSteps[0]).toBe("reconcile-settle")
})

describe("memory wiring reflection completion delivery", () => {
  describe("#given a pending completion and a bound session with a real UI callback", () => {
    describe("#when afterBind drains the identity completion directory", () => {
      test("#then the completion is consumed into the transcript without a toast", async () => {
        // given
        const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-wiring-notify-")))
        roots.push(root)
        const identity = createMemoryIdentityContext({
          identity: "agent-notify",
          identityPaths: buildIdentityPaths(root, "agent-notify"),
          binding: { identity: "agent-notify", repoPathHash: "hash", boundAt: 1 },
        })
        const completionsDir = join(identity.identityPaths.reflection, "completions")
        await mkdir(completionsDir, { recursive: true })
        await writeFile(
          join(completionsDir, "run-notify.json"),
          `${JSON.stringify({
            schemaVersion: 1,
            runId: "run-notify",
            identity: "agent-notify",
            category: "quick",
            conversationIds: ["past-session"],
            trigger: "manual",
            outcome: "failed",
            reason: "child_exit",
            detail: "fixture failure",
            startedAt: "2026-08-12T00:00:00.000Z",
            finishedAt: new Date().toISOString(),
            delivery: { status: "pending" },
          })}\n`,
        )
        const sessionId = "current-session"
        const notifications: Array<{ message: string; level: string }> = []
        const runtime = {
          reconcile: async () => {},
        } as unknown as MemoryIdentityRuntime
        const wiring = createMemoryWiring({
          sessions: new Map([[sessionId, { context: identity }]]),
          loadConfig: () => loadedMemoryConfig(memorySettings()),
          cwd: () => root,
          env: {},
          createRuntime: () => runtime,
        })
        const pi = new MemoryFakeExtensionAPI()
        const bindContext = {
          sessionManager: {
            getSessionId: () => sessionId,
            getEntryCount: () => [].length,
            getEntries: async () => [],
          },
          ui: {
            setStatus: () => {},
            notify: (message: string, level: string) => notifications.push({ message, level }),
          },
        }

        // when
        await wiring.afterBind(pi, sessionId, identity, bindContext)

        // then
        expect(notifications).toEqual([])
        expect(JSON.parse(await readFile(join(completionsDir, "run-notify.json"), "utf8"))).toMatchObject({
          delivery: { status: "consumed", sessionId },
        })
      })
    })
  })
})

describe("memory wiring reflection policy", () => {
  test("#given reflection disabled for the bound agent #when an automatic settle arrives #then no reservation evaluation starts", async () => {
    const settings = memorySettings()
    settings.agents["agent-test"] = { reflection: { enabled: false } }
    const { pi, evaluations } = await reflectionFixture(settings)

    await pi.dispatch("agent_end", { aborted: false, willRetry: false }, eventCtx)
    await pi.dispatch("agent_settled", {}, eventCtx)

    expect(evaluations.count).toBe(0)
  })

  test("#given the memory block is absent #when an automatic settle arrives #then schema-default reflection remains enabled", async () => {
    const { pi, evaluations } = await reflectionFixture(undefined)

    await pi.dispatch("agent_end", { aborted: false, willRetry: false }, eventCtx)
    await pi.dispatch("agent_settled", {}, eventCtx)

    expect(evaluations.count).toBe(1)
  })
})

/**
 * Drives the real wiring with an injected timer set, so a reflection launch actually starts the
 * footer animation. The spinner must be genuinely running before a stop path is asserted -
 * otherwise "zero live handles" passes for the trivial reason that nothing ever started.
 */
async function liveFooterHarness(): Promise<{
  readonly wiring: ReturnType<typeof createMemoryWiring>
  readonly statusCalls: Array<{ key: string; text: string | undefined }>
  readonly eventCtx: unknown
  readonly sessionId: string
  readonly liveTimers: () => number
  readonly advanceFrames: (ticks: number) => void
  readonly startReflection: () => Promise<void>
  readonly pi: MemoryFakeExtensionAPI
}> {
  const fixture = await createFixture()
  const pi = new MemoryFakeExtensionAPI()
  const statusCalls: Array<{ key: string; text: string | undefined }> = []
  const handles = new Map<number, () => void>()
  let nextHandle = 1
  const timers = {
    set(callback: () => void) {
      const handle = nextHandle
      nextHandle += 1
      handles.set(handle, callback)
      return handle
    },
    clear(handle: number | ReturnType<typeof setTimeout>) {
      handles.delete(handle as number)
    },
  }
  const runtime = {
    store: {
      evaluate: async () => ({
        status: "active",
        run: {
          runId: "run-live-1",
          request: { trigger: "settled", conversationIds: [fixture.sessionId], snapshots: [] },
        },
      }),
    },
    launch: () => {},
    reconcile: async () => {},
  } as unknown as MemoryIdentityRuntime
  const wiring = createMemoryWiring({
    sessions: new Map([[fixture.sessionId, { context: fixture.context, memoryStatusAttempted: false }]]),
    loadConfig: () => loadedMemoryConfig(memorySettings()),
    cwd: () => fixture.cwd,
    env: fixture.env,
    refreshStatus: fakeRefreshMemoryStatus,
    footerTimers: timers,
    createRuntime: () => runtime,
  })
  const eventCtx = sessionContext(fixture.sessionId, statusCalls)
  wiring.registerStatic(pi, componentContext())

  return {
    wiring,
    statusCalls,
    eventCtx,
    sessionId: fixture.sessionId,
    pi,
    liveTimers: () => handles.size,
    advanceFrames(ticks) {
      for (let tick = 0; tick < ticks; tick += 1) {
        for (const [handle, callback] of [...handles]) {
          if (handles.delete(handle)) callback()
        }
      }
    },
    async startReflection() {
      await pi.dispatch(
        "input",
        { type: "input", source: "rpc", inputId: "first-real-input", text: "Work on this." },
        eventCtx,
      )
      await pi.dispatch(
        "input_disposition",
        { type: "input_disposition", inputId: "first-real-input", disposition: "started" },
        eventCtx,
      )
      await pi.dispatch("agent_end", { aborted: false, willRetry: false }, eventCtx)
      await pi.dispatch("agent_settled", {}, eventCtx)
    },
  }
}

describe("print-mode shutdown context (#7114)", () => {
  test.each(["none", "same id", "different id"])("replacement bind: %s", async (replacement) => {
    const root = await mkdtemp(join(tmpdir(), "omo-7114-"))
    roots.push(root)
    const identity = createMemoryIdentityContext({
      identity: "agent",
      identityPaths: buildIdentityPaths(root, "agent"),
      binding: { identity: "agent", repoPathHash: "hash", boundAt: 1 },
    })
    const id = "retiring"
    const next = replacement === "different id" ? "next" : id
    let deps: MemoryIdentityRuntimeDeps | undefined
    const wiring = createMemoryWiring({
      sessions: new Map([
        [id, { context: identity }],
        [next, { context: identity }],
      ]),
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      cwd: () => root,
      env: {},
      createRuntime: (_, runtimeDeps) => {
        deps = runtimeDeps
        return {
          store: { evaluate: async () => undefined },
          reconcile: async () => {},
          settled: async () => {},
        } as unknown as MemoryIdentityRuntime
      },
    })
    const successor = new MemoryFakeExtensionAPI()
    const registry = { find: () => undefined, getProviderAuth: () => undefined }
    const nextRegistry = { ...registry }
    const bound = new MemoryFakeExtensionAPI()
    const ctx = sessionContext(id)
    wiring.registerStatic(bound, componentContext())
    await wiring.afterBind(bound, id, identity, ctx)
    await bound.dispatch("input", { source: "rpc", inputId: "turn", text: "Continue." }, ctx)
    await bound.dispatch("input_disposition", { inputId: "turn", disposition: "started" }, ctx)
    await bound.dispatch("agent_settled", {}, ctx)
    expect(deps).toBeDefined()
    if (replacement !== "none") {
      await wiring.afterBind(successor, next, identity, { ...sessionContext(next), modelRegistry: nextRegistry })
    }
    let observed: unknown
    let live: boolean | undefined
    wiring.registerShutdownEvaluator(() => {
      observed = deps?.resolveModelRegistry()
      const session = deps?.liveSession?.()
      live = session !== undefined
      session?.api.appendEntry("successor-probe", {})
    })
    const input = {
      reason: "quit" as const,
      sessionId: id,
      deadlineAt: Date.now() + 30_000,
      eventCtx: { ...sessionContext(id), modelRegistry: registry },
    }
    await wiring.onSessionShutdown(input)
    expect(observed).toBe(replacement === "none" ? registry : nextRegistry)
    expect(live).toBe(replacement !== "none")
    if (replacement !== "none") expect(successor.entries).toContainEqual({ customType: "successor-probe", data: {} })
  })
})

describe("facts shutdown wiring", () => {
  for (const oneShot of [true, false]) {
    test(`#given oneShot=${oneShot} #when a user turn settles #then the facts extractor launches ${oneShot ? "zero times" : "once"}`, async () => {
      const fixture = await createFixture()
      const context = createMemoryIdentityContext({ ...fixture.context, oneShot })
      let launches = 0
      const pi = new MemoryFakeExtensionAPI()
      const wiring = createMemoryWiring({
        sessions: new Map([[fixture.sessionId, { context }]]),
        loadConfig: () => loadedMemoryConfig(memorySettings({ facts: { enabled: true, debounce_settles: 1 } })),
        cwd: () => fixture.cwd,
        env: fixture.env,
        createFactsExtractor: () => ({
          launchPending: async () => {
            launches++
          },
          reconcilePending: async () => {},
        }),
      })
      wiring.registerStatic(pi, componentContext())
      const entry = { type: "message", message: { role: "user", content: "Remember this turn." } }
      const eventCtx = sessionContext(fixture.sessionId, undefined, [entry])
      await pi.dispatch(
        "input",
        { type: "input", source: "rpc", inputId: "turn", text: "Remember this turn." },
        eventCtx,
      )
      await pi.dispatch(
        "input_disposition",
        { type: "input_disposition", inputId: "turn", disposition: "started" },
        eventCtx,
      )
      await pi.dispatch("agent_settled", {}, eventCtx)
      expect(launches).toBe(oneShot ? 0 : 1)
    })
  }

  const FIXED_NOW = 10_000
  const fixedClock = () => FIXED_NOW

  async function factsShutdownFixture() {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-facts-shutdown-")))
    roots.push(root)
    const sessionId = "session-facts-shutdown"
    const identity = createMemoryIdentityContext({
      identity: "facts-shutdown-agent",
      identityPaths: buildIdentityPaths(root, "facts-shutdown-agent"),
      binding: { identity: "facts-shutdown-agent", repoPathHash: "hash", boundAt: 1 },
    })
    const sequence: string[] = []
    const wiring = createMemoryWiring({
      sessions: new Map([[sessionId, { context: identity }]]),
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      cwd: () => root,
      env: {},
      createRuntime: () => ({ reconcile: async () => {} }) as unknown as MemoryIdentityRuntime,
      createFactsExtractor: () => ({
        launchPending: async () => undefined,
        reconcilePending: async () => undefined,
        cancelActive: async () => {
          sequence.push("cancel")
        },
      }),
    })
    wiring.registerShutdownEvaluator(async () => {
      sequence.push("drain")
    })
    return { wiring, sessionId, sequence }
  }

  test("#given an active facts launch #when the session shuts down within its budget #then facts cancellation runs before the shutdown drain", async () => {
    // given
    const { wiring, sessionId, sequence } = await factsShutdownFixture()

    // when
    await wiring.onSessionShutdown({
      reason: "quit",
      sessionId,
      deadlineAt: FIXED_NOW + 60_000,
      now: fixedClock,
    })

    // then
    expect(sequence).toEqual(["cancel", "drain"])
  })

  test("#given an active facts launch #when the session shuts down past its deadline #then facts cancellation still runs and the shutdown drain is skipped", async () => {
    // given
    const { wiring, sessionId, sequence } = await factsShutdownFixture()

    // when
    await wiring.onSessionShutdown({
      reason: "quit",
      sessionId,
      deadlineAt: FIXED_NOW - 1,
      now: fixedClock,
    })

    // then
    expect(sequence).toEqual(["cancel"])
  })
})

describe("session shutdown pre-drain bounds", () => {
  const ROLLOUTS = "reference/rollouts.md"
  const mockModel: SenpiModelPort = { provider: "omo-mock", id: "mock-1" }
  const mockRegistry = {
    getAvailable: () => [mockModel],
    find: (provider: string, modelId: string) =>
      provider === mockModel.provider && modelId === mockModel.id ? mockModel : undefined,
    getProviderAuth: () => undefined,
  }

  interface BoundedShutdownFixture {
    readonly wiring: ReturnType<typeof createMemoryWiring>
    readonly warnings: { readonly message: string; readonly details: unknown }[]
    readonly sessionId: string
    readonly eventCtx: Record<string, unknown>
    readonly pi: MemoryFakeExtensionAPI
  }

  /** A bound session over a real memory repo, so the Kibitzer composition and the drain are the live ones. */
  async function boundedShutdownFixture(
    overrides: Partial<Parameters<typeof createMemoryWiring>[0]> = {},
  ): Promise<BoundedShutdownFixture> {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-shutdown-bounds-")))
    roots.push(root)
    const identityName = "shutdown-bounds-agent"
    const paths = buildIdentityPaths(join(root, "memory"), identityName)
    const repo = new GitMemoryRepo({ dir: paths.repo, agentId: identityName })
    await repo.init({
      seedFiles: [
        { relativePath: "system/persona.md", content: "---\ndescription: Persona\n---\npersona\n" },
        { relativePath: ROLLOUTS, content: "---\ndescription: Rollout guidance\n---\nDrain nodes before a rollout.\n" },
      ],
    })
    const context = createMemoryIdentityContext({
      identity: identityName,
      identityPaths: paths,
      binding: { identity: identityName, repoPathHash: "hash", boundAt: 1 },
    })
    const sessionId = "session-shutdown-bounds"
    const warnings: { message: string; details: unknown }[] = []
    const memory = memorySettings()
    const wiring = createMemoryWiring({
      sessions: new Map([[sessionId, { context }]]),
      loadConfig: () => ({
        ...loadedMemoryConfig(memory),
        config: { memory, categories: { quick: { model: "omo-mock/mock-1" } } },
      }),
      cwd: () => root,
      env: {},
      logger: {
        info: () => {},
        warn: (message, details) => {
          warnings.push({ message, details })
        },
        error: () => {},
      },
      createRuntime: () => ({ reconcile: async () => {} }) as unknown as MemoryIdentityRuntime,
      ...overrides,
    })
    const pi = new MemoryFakeExtensionAPI()
    wiring.registerStatic(pi, componentContext())
    const branch = [{ type: "message", message: { role: "user", content: "Drain nodes before rollout." } }]
    return {
      wiring,
      warnings,
      sessionId,
      pi,
      eventCtx: {
        sessionManager: {
          getSessionId: () => sessionId,
          getEntryCount: () => branch.length,
          getEntries: async () => branch,
          getBranch: async () => branch,
        },
        hasPendingMessages: () => false,
        isIdle: () => false,
        modelRegistry: mockRegistry,
      },
    }
  }

  function budgetWarnings(
    warnings: readonly { readonly message: string; readonly details: unknown }[],
    step: string,
  ): unknown[] {
    return warnings
      .filter((call) => call.message === "memory shutdown drain hit its budget")
      .map((call) => call.details)
      .filter((details) => (details as { step?: string } | undefined)?.step === step)
  }

  test("#given a Kibitzer whose shutdown never resolves #when the session shuts down #then the handler returns at the drain deadline and the drain still runs", async () => {
    // given: the resident child start never returns, so the sidecar's shutdown is stuck behind the
    // per-session mutex exactly as a stalled startChild strands it in production.
    const started = Promise.withResolvers<undefined>()
    const f = await boundedShutdownFixture({
      kibitzerChildStarter: {
        createRunner: () => ({
          start: async () => {
            started.resolve(undefined)
            return await new Promise<never>(() => {})
          },
        }),
      },
    })
    await f.pi.dispatch(
      "input",
      { type: "input", source: "rpc", inputId: "real-prompt", text: "Read the rollout guide." },
      f.eventCtx,
    )
    await f.pi.dispatch(
      "input_disposition",
      { type: "input_disposition", inputId: "real-prompt", disposition: "started" },
      f.eventCtx,
    )
    await f.pi.dispatch("tool_call", { toolName: "read", input: { path: ROLLOUTS } }, f.eventCtx)
    await withinMs(started.promise, "the resident child start", remainingTestTime())

    // when
    const startedAt = Date.now()
    await withinMs(
      f.wiring.onSessionShutdown({
        reason: "quit",
        sessionId: f.sessionId,
        deadlineAt: Date.now() + 300,
        now: () => Date.now(),
      }),
      "the bounded session shutdown",
      remainingTestTime(),
    )
    const elapsed = Date.now() - startedAt

    // then
    expect(elapsed).toBeLessThan(5_000)
    expect(budgetWarnings(f.warnings, "kibitzer-shutdown")).toHaveLength(1)
    // The drain that follows the abandoned await still ran: it reported its own spent budget.
    expect(budgetWarnings(f.warnings, "facts-enqueue")).toHaveLength(1)
  })

  test("#given facts cancellation that never resolves #when the session shuts down #then the handler returns at the drain deadline and the drain still runs", async () => {
    // given
    const entered = Promise.withResolvers<undefined>()
    const f = await boundedShutdownFixture({
      createFactsExtractor: () => ({
        launchPending: async () => undefined,
        reconcilePending: async () => undefined,
        cancelActive: async () => {
          entered.resolve(undefined)
          await new Promise<void>(() => {})
        },
      }),
    })

    // when
    const startedAt = Date.now()
    await withinMs(
      f.wiring.onSessionShutdown({
        reason: "quit",
        sessionId: f.sessionId,
        deadlineAt: Date.now() + 300,
        now: () => Date.now(),
      }),
      "the bounded session shutdown",
      remainingTestTime(),
    )
    const elapsed = Date.now() - startedAt

    // then
    await withinMs(entered.promise, "the facts cancellation", remainingTestTime())
    expect(elapsed).toBeLessThan(5_000)
    expect(budgetWarnings(f.warnings, "facts-cancel")).toHaveLength(1)
    expect(budgetWarnings(f.warnings, "facts-enqueue")).toHaveLength(1)
  })
})

describe("session shutdown journal durability", () => {
  // Issue #7889: the pre-drain awaits (kibitzer drain, gate cancel, facts cancel) run inside the
  // same handler as the drain but BEFORE it, while the 1500ms budget is already fixed at entry, so
  // slow pre-drain work starved the FIRST drain step - journal-flush - and the session's journal
  // tail was never made durable. The invariant is reason-independent: every ShutdownReason goes
  // through the same handler, and reload alone accounts for 183 of the 199 measured events.
  for (const reason of ["quit", "reload", "new", "resume", "fork"] as const) {
    test(`#given pre-drain work that consumes the entire drain budget #when a ${reason} shutdown runs #then the journal flush still runs and only optional work is dropped`, async () => {
      // given
      const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-journal-durability-")))
      roots.push(root)
      const sessionId = "session-journal-durability"
      const identity = createMemoryIdentityContext({
        identity: "journal-durability-agent",
        identityPaths: buildIdentityPaths(root, "journal-durability-agent"),
        binding: { identity: "journal-durability-agent", repoPathHash: "hash", boundAt: 1 },
      })
      const budgetWarnings: { readonly message: string; readonly details: unknown }[] = []
      let clock = 10_000
      const wiring = createMemoryWiring({
        sessions: new Map([[sessionId, { context: identity }]]),
        loadConfig: () => loadedMemoryConfig(memorySettings()),
        cwd: () => root,
        env: {},
        logger: {
          info: () => {},
          warn: (message, details) => {
            budgetWarnings.push({ message, details })
          },
          error: () => {},
        },
        createRuntime: () => ({ reconcile: async () => {} }) as unknown as MemoryIdentityRuntime,
        // Pre-drain work stands in for every optional await the handler performs before the
        // drain: the facts cancellation burns the whole budget by advancing the clock past the
        // deadline fixed at handler entry.
        createFactsExtractor: () => ({
          launchPending: async () => undefined,
          reconcilePending: async () => undefined,
          cancelActive: async () => {
            clock = 100_000
          },
        }),
      })

      // when
      await wiring.onSessionShutdown({
        reason,
        sessionId,
        deadlineAt: clock + SESSION_SHUTDOWN_DRAIN_BUDGET_MS,
        now: () => clock,
      })

      // then
      const journalSkips = budgetWarnings.filter((call) => {
        if (call.message !== "memory shutdown drain hit its budget") return false
        return (call.details as { step?: string } | undefined)?.step === "journal-flush"
      })
      expect(journalSkips).toHaveLength(0)
      const optionalSkips = budgetWarnings.filter((call) => {
        if (call.message !== "memory shutdown drain hit its budget") return false
        return (call.details as { step?: string } | undefined)?.step === "facts-enqueue"
      })
      expect(optionalSkips).toHaveLength(1)
      expect((optionalSkips[0]?.details as { remainingMs?: number } | undefined)?.remainingMs).toBe(0)
    })
  }
})

describe("memory footer live wiring", () => {
  test("#given a spinner animating mid-session #when the footer is cleared #then the timer is released and nothing repaints", async () => {
    const harness = await liveFooterHarness()

    await harness.startReflection()
    harness.advanceFrames(2)

    // Non-vacuity: the animation is genuinely live before clearStatus is exercised.
    expect(harness.liveTimers()).toBe(1)
    expect(harness.statusCalls.some((call) => call.text?.includes("reflecting") === true)).toBe(true)

    harness.wiring.clearStatus(harness.eventCtx)
    const afterClear = harness.statusCalls.length

    expect(harness.liveTimers()).toBe(0)
    harness.advanceFrames(10)
    expect(harness.statusCalls).toHaveLength(afterClear)
    expect(harness.statusCalls.at(-1)).toEqual({ key: "memory", text: undefined })
  })

  test("#given a spinner animating mid-session #when the session shuts down #then the animation timer is released", async () => {
    const harness = await liveFooterHarness()

    await harness.startReflection()
    harness.advanceFrames(2)

    expect(harness.liveTimers()).toBe(1)

    await harness.wiring.onSessionShutdown({
      reason: "quit",
      sessionId: harness.sessionId,
      deadlineAt: Date.now() + 1_000,
      now: () => Date.now(),
    })
    const afterShutdown = harness.statusCalls.length

    expect(harness.liveTimers()).toBe(0)
    harness.advanceFrames(10)
    expect(harness.statusCalls).toHaveLength(afterShutdown)
  })
})

describe("memory wiring notice warnings", () => {
  test("#given a soul watermark publication whose directory sync fails #when a turn starts #then the warning reaches the component logger", async () => {
    // given: a bound repo whose first watermark publication hits a post-rename directory-sync failure;
    // wiring-static's onWarn sink is the only path from memory-core's warning to options.logger (#11353).
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-wiring-warn-")))
    roots.push(root)
    const identity = "wiring-warn-agent"
    const paths = buildIdentityPaths(root, identity)
    const repo = new GitMemoryRepo({ dir: paths.repo, agentId: identity })
    await repo.init({
      seedFiles: [{ relativePath: "system/persona.md", content: "---\ndescription: Persona\n---\npersona\n" }],
    })
    const context = createMemoryIdentityContext({
      identity,
      identityPaths: paths,
      binding: { identity, repoPathHash: "hash", boundAt: 1 },
    })
    const warnings: { readonly message: string; readonly details: unknown }[] = []
    const pi = new MemoryFakeExtensionAPI()
    createMemoryWiring({
      sessions: new Map([["session-warn", { context }]]),
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      cwd: () => root,
      env: {},
      logger: {
        info: () => {},
        warn: (message, details) => {
          warnings.push({ message, details })
        },
        error: () => {},
      },
    }).registerStatic(pi, componentContext())
    const sync = durability.syncJournalDirectory
    const intercepted = spyOn(durability, "syncJournalDirectory").mockImplementation(async (dir) => {
      if (dir !== paths.notices) return sync(dir)
      throw Object.assign(new Error("injected directory sync failure"), { code: "EIO" })
    })
    try {
      // when
      await pi.dispatch(
        "before_agent_start",
        { type: "before_agent_start", prompt: "continue", systemPrompt: "BASE" },
        sessionContext("session-warn"),
      )
    } finally {
      intercepted.mockRestore()
    }

    // then: both watermark publications publish under the failing directory sync, and each warning
    // reaches the component logger through the wiring's onWarn sink.
    expect(warnings).toHaveLength(2)
    expect(warnings.some((call) => call.message.includes("soul watermark directory sync failed"))).toBe(true)
    expect(warnings.some((call) => call.message.includes("agreements watermark directory sync failed"))).toBe(true)
    expect(warnings.every((call) => call.details === "EIO")).toBe(true)
  })
})
