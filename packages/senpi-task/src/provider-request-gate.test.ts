import { describe, expect, test } from "bun:test"

import { refuseChildWhenEngineCannotEnforce, refuseUnlistedProviderRequest } from "./provider-request-gate"
import { RunnerError } from "./runners/in-process/runner-error"

// omo#10378 F1: on an engine that sends a request after a handler throws, the gate stops the turn before throwing.

const UNLISTED = { type: "before_provider_request", payload: {}, model: { provider: "opengateway", id: "glm-5.3" } }
const LISTED = { type: "before_provider_request", payload: {}, model: { provider: "opencodex", id: "glm-5.3" } }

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
  test("#given an engine that cannot refuse #when an unlisted provider's request arrives #then the turn is aborted before the refusal is thrown", () => {
    // given
    const { ctx, aborts } = contextRecordingAborts()

    // when
    const outcome = thrown(() => refuseUnlistedProviderRequest(UNLISTED, ["opencodex"], ctx, false))

    // then
    expect(outcome).toBe("ProviderRequestRefusedError")
    expect(aborts).toEqual(["system"])
  })

  test("#given an engine that refuses #when an unlisted provider's request arrives #then only the refusal is thrown", () => {
    // given
    const { ctx, aborts } = contextRecordingAborts()

    // when
    const outcome = thrown(() => refuseUnlistedProviderRequest(UNLISTED, ["opencodex"], ctx, true))

    // then
    expect(outcome).toBe("ProviderRequestRefusedError")
    expect(aborts).toEqual([])
  })

  test("#given an engine that cannot refuse and a context with no abort #when an unlisted provider's request arrives #then the typed refusal is thrown", () => {
    // given
    const ctx = {}

    // when
    const outcome = thrown(() => refuseUnlistedProviderRequest(UNLISTED, ["opencodex"], ctx, false))

    // then
    expect(outcome).toBe("DelegationRefusedEngineCannotEnforce")
  })

  test("#given a listed provider #when its request arrives on an engine that cannot refuse #then nothing is aborted", () => {
    // given
    const { ctx, aborts } = contextRecordingAborts()

    // when
    const outcome = thrown(() => refuseUnlistedProviderRequest(LISTED, ["opencodex"], ctx, false))

    // then
    expect(outcome).toBe("sent")
    expect(aborts).toEqual([])
  })
})

describe("refuseChildWhenEngineCannotEnforce", () => {
  test("#given no task.allowedProviders #when a child starts #then the engine is not probed and the start goes on", async () => {
    // given
    const probes: string[] = []

    // when
    await refuseChildWhenEngineCannotEnforce(undefined, () => {
      probes.push("probed")
      return Promise.resolve(false)
    })

    // then
    expect(probes).toEqual([])
  })

  test("#given task.allowedProviders on an engine that refuses #when a child starts #then the start goes on", async () => {
    // given / when / then
    await expect(
      refuseChildWhenEngineCannotEnforce(["opencodex"], () => Promise.resolve(true)),
    ).resolves.toBeUndefined()
  })

  test("#given task.allowedProviders on an engine that cannot refuse #when a child starts #then it is refused with the named cause", async () => {
    // given / when
    const error = await refuseChildWhenEngineCannotEnforce(["opencodex"], () => Promise.resolve(false)).catch(
      (caught: unknown) => caught,
    )

    // then
    expect(RunnerError.is(error) && error.failure.kind).toBe("model_unavailable")
    expect(RunnerError.is(error) && error.failure.cause instanceof Error && error.failure.cause.name).toBe(
      "DelegationRefusedEngineCannotEnforce",
    )
  })
})
