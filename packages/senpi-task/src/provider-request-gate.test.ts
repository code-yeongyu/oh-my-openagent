import { describe, expect, test } from "bun:test"

import { refuseUnlistedProviderRequest } from "./provider-request-gate"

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
