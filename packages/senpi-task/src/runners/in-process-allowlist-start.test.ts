import { describe, expect, test } from "bun:test"

import { loadSenpiBarrel } from "../lazy/senpi-barrel"
import { InProcessRunner } from "./in-process"
import { RunnerError } from "./in-process/runner-error"
import { baseSpec } from "./in-process-child-spec.test-support"

// omo#10378: an engine without code-yeongyu/senpi#8465 sends a request a before_provider_request handler throws on, and
// aborting the turn does not reach a compaction summary, so with task.allowedProviders set no in-process child starts
// or resumes on it. Skipped once the loaded engine can refuse a request itself.
const engineRefuses = typeof Reflect.get(await loadSenpiBarrel(), "isProviderRequestRefusal") === "function"

function refusalOf(error: unknown): { readonly kind?: string; readonly cause?: string } {
  if (!RunnerError.is(error)) return {}
  const cause = error.failure.cause
  return { kind: error.failure.kind, ...(cause instanceof Error ? { cause: cause.name } : {}) }
}

function runnerRecordingSessions(allowedProviders?: readonly string[]): {
  readonly runner: InProcessRunner
  readonly created: number[]
} {
  const created: number[] = []
  const runner = new InProcessRunner({
    ...(allowedProviders === undefined ? {} : { allowedProviders: () => allowedProviders }),
    createSession: () => {
      created.push(1)
      return Promise.reject(new Error("no session is opened in this test"))
    },
  })
  return { runner, created }
}

describe.skipIf(engineRefuses)("in-process runner on an engine that cannot refuse a provider request", () => {
  test("#given task.allowedProviders #when a child starts #then it is refused before any session is opened", async () => {
    // given
    const { runner, created } = runnerRecordingSessions(["opencodex"])

    // when
    const error = await runner.start(baseSpec()).catch((caught: unknown) => caught)

    // then
    expect(refusalOf(error)).toEqual({ kind: "model_unavailable", cause: "DelegationRefusedEngineCannotEnforce" })
    expect(created).toEqual([])
  })

  test("#given task.allowedProviders #when a recorded child resumes #then it is refused before its session is read", async () => {
    // given
    const { runner } = runnerRecordingSessions(["opencodex"])

    // when
    const error = await runner.resume(baseSpec(), "/no/such/session.jsonl").catch((caught: unknown) => caught)

    // then
    expect(refusalOf(error)).toEqual({ kind: "model_unavailable", cause: "DelegationRefusedEngineCannotEnforce" })
  })

  test("#given no task.allowedProviders #when a child starts #then it goes on to open its session", async () => {
    // given
    const { runner, created } = runnerRecordingSessions()

    // when
    const error = await runner.start(baseSpec()).catch((caught: unknown) => caught)

    // then
    expect(refusalOf(error).kind).toBe("session-create-failed")
    expect(created).toEqual([1])
  })
})
