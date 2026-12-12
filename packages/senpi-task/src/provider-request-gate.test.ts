import { describe, expect, test } from "bun:test"

import {
  refuseChildWhenEngineCannotEnforce,
  refuseCompactionWhenEngineCannotEnforce,
  refuseUnlistedProviderRequest,
} from "./provider-request-gate"
import { RunnerError } from "./runners/in-process/runner-error"

// omo#10378: the per-request gate of a delegated child. On an engine that refuses a request a handler throws on
// (senpi#8465) only an unlisted request is refused. On one that sends the request anyway, task.allowedProviders cannot
// be held per request, so - as at child start - every request of the child is refused and its turn aborted.

const UNLISTED = { type: "before_provider_request", payload: {}, model: { provider: "opengateway", id: "glm-5.3" } }
const LISTED = { type: "before_provider_request", payload: {}, model: { provider: "opencodex", id: "glm-5.3" } }
const REFUSES = () => true
const CANNOT_REFUSE = () => false

function contextRecordingAborts(): { readonly ctx: { abort: (source?: string) => void }; readonly aborts: string[] } {
  const aborts: string[] = []
  return { ctx: { abort: (source) => aborts.push(source ?? "") }, aborts }
}

function thrown(run: () => void): string {
  try {
    run()
    return "sent"
  } catch (error) {
    return error instanceof Error ? error.name : String(error)
  }
}

describe("refuseUnlistedProviderRequest", () => {
  test.each([
    { request: "an unlisted", event: UNLISTED },
    { request: "a listed", event: LISTED },
  ])(
    "#given an engine that cannot refuse #when $request provider's request arrives #then the turn is aborted and the engine refusal is thrown",
    ({ event }) => {
      // given
      const { ctx, aborts } = contextRecordingAborts()

      // when
      const outcome = thrown(() => refuseUnlistedProviderRequest(event, ["opencodex"], ctx, CANNOT_REFUSE))

      // then
      expect(outcome).toBe("DelegationRefusedEngineCannotEnforce")
      expect(aborts).toEqual(["system"])
    },
  )

  test("#given an engine that cannot refuse and a context with no abort #when a request arrives #then the same engine refusal is thrown", () => {
    // given / when
    const outcome = thrown(() => refuseUnlistedProviderRequest(LISTED, ["opencodex"], {}, CANNOT_REFUSE))

    // then
    expect(outcome).toBe("DelegationRefusedEngineCannotEnforce")
  })

  test("#given an engine that refuses #when an unlisted provider's request arrives #then only the refusal is thrown", () => {
    // given
    const { ctx, aborts } = contextRecordingAborts()

    // when
    const outcome = thrown(() => refuseUnlistedProviderRequest(UNLISTED, ["opencodex"], ctx, REFUSES))

    // then
    expect(outcome).toBe("ProviderRequestRefusedError")
    expect(aborts).toEqual([])
  })

  test("#given an engine that refuses #when a listed provider's request arrives #then it is sent", () => {
    // given
    const { ctx, aborts } = contextRecordingAborts()

    // when
    const outcome = thrown(() => refuseUnlistedProviderRequest(LISTED, ["opencodex"], ctx, REFUSES))

    // then
    expect(outcome).toBe("sent")
    expect(aborts).toEqual([])
  })

  test("#given no task.allowedProviders on an engine that cannot refuse #when a request arrives #then it is sent", () => {
    // given
    const { ctx, aborts } = contextRecordingAborts()

    // when
    const outcome = thrown(() => refuseUnlistedProviderRequest(UNLISTED, undefined, ctx, CANNOT_REFUSE))

    // then
    expect(outcome).toBe("sent")
    expect(aborts).toEqual([])
  })
})

describe("refuseCompactionWhenEngineCannotEnforce", () => {
  test.each([
    { allowed: ["opencodex"], engineRefuses: CANNOT_REFUSE, expected: { cancel: true } },
    { allowed: ["opencodex"], engineRefuses: REFUSES, expected: undefined },
    { allowed: undefined, engineRefuses: CANNOT_REFUSE, expected: undefined },
  ])(
    "#given allowlist $allowed #when a compaction starts #then the answer is $expected",
    ({ allowed, engineRefuses, expected }) => {
      // given / when / then: a compaction summary runs under its own controller, which aborting the turn cannot reach
      expect(refuseCompactionWhenEngineCannotEnforce(allowed, engineRefuses)).toEqual(expected)
    },
  )
})

describe("refuseChildWhenEngineCannotEnforce", () => {
  test("#given no task.allowedProviders #when a child starts #then the engine is not probed and the start goes on", async () => {
    // given
    const probes: string[] = []

    // when
    await refuseChildWhenEngineCannotEnforce(undefined, () => {
      probes.push("probed")
      return false
    })

    // then
    expect(probes).toEqual([])
  })

  test("#given task.allowedProviders on an engine that refuses #when a child starts #then the start goes on", async () => {
    // given / when / then
    await expect(refuseChildWhenEngineCannotEnforce(["opencodex"], REFUSES)).resolves.toBeUndefined()
  })

  test("#given task.allowedProviders on an engine that cannot refuse #when a child starts #then it is refused with the named cause", async () => {
    // given / when
    const error = await refuseChildWhenEngineCannotEnforce(["opencodex"], CANNOT_REFUSE).catch(
      (caught: unknown) => caught,
    )

    // then
    expect(RunnerError.is(error) && error.failure.kind).toBe("model_unavailable")
    expect(RunnerError.is(error) && error.failure.cause instanceof Error && error.failure.cause.name).toBe(
      "DelegationRefusedEngineCannotEnforce",
    )
  })
})
