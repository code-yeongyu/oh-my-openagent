import { describe, expect, test } from "bun:test"

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { CreateAgentSessionOptions } from "@code-yeongyu/senpi"

import { InProcessRunner, RunnerError, type ChildSpec } from "../runners/in-process"
import { createFakeSession } from "../runners/in-process-child-spec.test-support"
import { withoutExcludedFallbacks, withoutExcludedSelectors } from "./exclude-fallbacks"
import { createInProcessManagedRunner } from "./runner"
import type { ManagedStartSpec } from "./types"

// omo#10378: an in-process child's every provider request - its first prompt, a task_send follow-up to the resident
// session, an in-session fallback - passes its own loader's `before_provider_request`, which holds it to the
// task.allowedProviders read at that request; a persisted fallback chain is cut to the listed providers.

const ALLOWED = ["opencodex"]
// The parent's live registry the planner hands an in-process child; under the list the child is scoped to its listed
// models, and a list matching none of them refuses the start (omo#16712).
const PARENT_REGISTRY = {
  getAvailable: () => [{ provider: "opencodex", id: "glm-5.3" }],
} as unknown as ChildSpec["modelRegistry"]

function spec(overrides: Partial<ManagedStartSpec> = {}): ManagedStartSpec {
  return {
    taskId: "st_child",
    cwd: "/tmp/project",
    stateDir: "/tmp/project/.omo/task",
    prompt: "work",
    depth: 1,
    parentSessionId: "parent",
    rootSessionId: "parent",
    ...overrides,
  }
}

type ChildHandler = (event: unknown, ctx: unknown) => unknown

// The child loader's own inline extension, as the engine would load it: the engine builtins need a live session.
async function childLoaderHandlers(
  allowed: () => readonly string[] | undefined,
  engineRefusesProviderRequests: () => boolean,
): Promise<{ readonly request: readonly ChildHandler[]; readonly compact: readonly ChildHandler[] }> {
  const dir = mkdtempSync(join(tmpdir(), "senpi-task-provider-gate-"))
  const stopped = new Error("stop once the session options are built")
  let captured: CreateAgentSessionOptions | undefined
  const runner = new InProcessRunner({
    allowedProviders: allowed,
    engineRefusesProviderRequests,
    createSession: async (options) => {
      captured = options
      throw stopped
    },
  })
  try {
    const started = runner.start({
      taskId: "st_child",
      cwd: dir,
      sessionDir: join(dir, "sessions"),
      agentDir: join(dir, "agent"),
      modelRegistry: PARENT_REGISTRY,
      prompt: "work",
      depth: 1,
      parentSessionId: "parent",
      rootSessionId: "parent",
    })
    const cause = await started.then(
      () => undefined,
      (error: unknown) => (RunnerError.is(error) ? error.failure.cause : error),
    )
    expect(cause).toBe(stopped)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const loader = captured?.resourceLoader
  if (loader === undefined) throw new Error("the child session was not built")
  await loader.reload()
  const inline = loader.getExtensions().extensions.filter((extension) => extension.path.startsWith("<inline:"))
  return {
    request: inline.flatMap((extension) => extension.handlers.get("before_provider_request") ?? []),
    compact: inline.flatMap((extension) => extension.handlers.get("session_before_compact") ?? []),
  }
}

async function childProviderRequestHandlers(allowed: () => readonly string[] | undefined) {
  return (await childLoaderHandlers(allowed, () => true)).request
}

async function requestOutcome(
  handlers: readonly ChildHandler[],
  model?: { provider: string; id: string },
  ctx: unknown = {},
): Promise<string> {
  try {
    for (const handler of handlers)
      await handler({ type: "before_provider_request", payload: {}, ...(model === undefined ? {} : { model }) }, ctx)
    return "sent"
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  }
}

describe("in-process child dispatch gate", () => {
  test("#given a resident child #when the allowlist narrows between two requests #then the next request is refused with the engine's refusal error", async () => {
    // given
    let allowed: readonly string[] | undefined = ["opencodex", "opengateway"]
    const handlers = await childProviderRequestHandlers(() => allowed)
    const unlisted = { provider: "opengateway", id: "deepseek/deepseek-v4-pro" }
    expect(await requestOutcome(handlers, unlisted)).toBe("sent")

    // when
    allowed = ["opencodex"]
    const outcome = await requestOutcome(handlers, unlisted)

    // then
    expect(outcome).toStartWith("ProviderRequestRefusedError: ")
    expect(outcome).toContain('"opengateway"')
    expect(outcome).toContain("task.allowedProviders")
    expect(await requestOutcome(handlers, { provider: "opencodex", id: "glm-5.3" })).toBe("sent")
  })

  test("#given an allowlist #when a request names no model #then it is refused; with no allowlist it is sent", async () => {
    expect(await requestOutcome(await childProviderRequestHandlers(() => ["opencodex"]))).toStartWith(
      "ProviderRequestRefusedError: ",
    )
    expect(await requestOutcome(await childProviderRequestHandlers(() => undefined))).toBe("sent")
  })

  test("#given a child started with no allowlist #when task.allowedProviders turns on #then its next request is refused", async () => {
    // given
    let allowed: readonly string[] | undefined
    const handlers = await childProviderRequestHandlers(() => allowed)
    const unlisted = { provider: "opengateway", id: "glm-5.3" }
    expect(await requestOutcome(handlers, unlisted)).toBe("sent")

    // when
    allowed = ["opencodex"]

    // then
    expect(await requestOutcome(handlers, unlisted)).toStartWith("ProviderRequestRefusedError: ")
  })

  test("#given a child started with no allowlist on an engine that cannot refuse #when task.allowedProviders turns on #then its next request aborts the turn and its compaction is cancelled", async () => {
    // given
    let allowed: readonly string[] | undefined
    const handlers = await childLoaderHandlers(
      () => allowed,
      () => false,
    )
    const aborts: string[] = []
    const ctx = { abort: (source?: string) => aborts.push(source ?? "") }
    const listed = { provider: "opencodex", id: "glm-5.3" }
    expect(await requestOutcome(handlers.request, listed, ctx)).toBe("sent")
    expect(
      await Promise.all(handlers.compact.map((handler) => handler({ type: "session_before_compact" }, ctx))),
    ).toEqual([undefined])

    // when
    allowed = ["opencodex"]

    // then
    expect(await requestOutcome(handlers.request, listed, ctx)).toStartWith("DelegationRefusedEngineCannotEnforce: ")
    expect(aborts).toEqual(["system"])
    expect(
      await Promise.all(handlers.compact.map((handler) => handler({ type: "session_before_compact" }, ctx))),
    ).toEqual([{ cancel: true }])
  })
})

describe("in-process child compaction under the gate", () => {
  test("#given a started child #when the gate refuses one of its requests #then that child's compaction in flight is stopped too", async () => {
    // given a child the runner started, whose session records compaction stops
    const dir = mkdtempSync(join(tmpdir(), "senpi-task-provider-gate-"))
    let captured: CreateAgentSessionOptions | undefined
    const stops: string[] = []
    const runner = new InProcessRunner({
      allowedProviders: () => ["opencodex"],
      engineRefusesProviderRequests: () => true,
      createSession: async (options) => {
        captured = options
        return { ...createFakeSession().session, abortCompaction: () => stops.push("stopped") }
      },
    })
    try {
      await runner.startStaged({
        taskId: "st_child",
        cwd: dir,
        sessionDir: join(dir, "sessions"),
        agentDir: join(dir, "agent"),
        modelRegistry: PARENT_REGISTRY,
        prompt: "work",
        depth: 1,
        parentSessionId: "parent",
        rootSessionId: "parent",
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    const loader = captured?.resourceLoader
    if (loader === undefined) throw new Error("the child session was not built")
    await loader.reload()
    const handlers = loader
      .getExtensions()
      .extensions.filter((extension) => extension.path.startsWith("<inline:"))
      .flatMap((extension) => extension.handlers.get("before_provider_request") ?? [])

    // when a listed and then an unlisted request go out
    const listed = await requestOutcome(handlers, { provider: "opencodex", id: "glm-5.3" })
    const unlisted = await requestOutcome(handlers, { provider: "opengateway", id: "glm-5.3" })

    // then only the refusal stops the compaction
    expect([listed, unlisted.split(":")[0]]).toEqual(["sent", "ProviderRequestRefusedError"])
    expect(stops).toEqual(["stopped"])
  })
})

describe("fallback chains", () => {
  test("#given a persisted chain naming an unlisted provider #when started or resumed #then it never reaches the child", async () => {
    const seen: ChildSpec[] = []
    const stopped = new Error("stop before the session opens")
    const capture = (child: ChildSpec) => {
      seen.push(child)
      return Promise.reject(stopped)
    }
    const runner = withoutExcludedFallbacks(
      createInProcessManagedRunner({ start: capture, resume: capture }),
      undefined,
      () => ALLOWED,
    )
    const persisted = spec({
      model: "opencodex/deepseek/deepseek-v4-pro",
      fallbackModels: [
        { source: "category", provider: "opengateway", model_id: "deepseek/deepseek-v4-pro", display: "x" },
        { source: "category", provider: "opencodex", model_id: "glm-5.3", display: "y" },
      ],
    })
    await expect(runner.start(persisted)).rejects.toBe(stopped)
    await expect(runner.resume?.(persisted, "/tmp/session.jsonl")).rejects.toBe(stopped)
    for (const child of seen) expect(child.fallbackModels?.map((model) => model.provider)).toEqual(["opencodex"])
  })

  test("#given a process child's selector chain #when filtered #then only listed providers remain", () => {
    expect(
      withoutExcludedSelectors(
        ["opengateway/deepseek/deepseek-v4-pro:high", "opencodex/glm-5.3", "deepseek-v4"],
        undefined,
        ALLOWED,
      ),
    ).toEqual(["opencodex/glm-5.3"])
  })
})
