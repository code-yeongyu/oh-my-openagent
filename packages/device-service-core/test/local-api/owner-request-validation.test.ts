import { afterEach, describe, expect, test } from "bun:test"
import { validateRequest, validateResponse } from "../../src/local-api/validate.ts"
import { cleanup, rawConnect, rawHandshake, startOwner } from "./support.ts"

afterEach(cleanup)

const handLink = { allowed: false, changedAt: "2026-01-01T00:00:00.000Z" }
const requests = [
  {
    request: { id: "read", type: "control.hand_link.get" },
    malformed: { allowed: true },
    data: handLink,
    invalid: { ...handLink, changedAt: null },
  },
  {
    request: { id: "write", type: "control.hand_link.set", allowed: false },
    malformed: { allowed: "false" },
    data: handLink,
    invalid: { ...handLink, allowed: 0 },
  },
  {
    request: { id: "attach", type: "hosted.attachment", session: "session-id", attached: true },
    malformed: { session: "s".repeat(257) },
    data: { attached: true },
    invalid: { attached: "true" },
  },
] as const

describe("owner operations recognized by the local client (#17090)", () => {
  for (const { request, malformed, data, invalid } of requests) {
    test(`${request.type} validates both directions before exposing the answer`, () => {
      expect(validateRequest(request)).toEqual({ ok: true, request })
      expect(validateRequest({ ...request, ...malformed }).ok).toBe(false)
      const answer = { id: request.id, type: "response", ok: true, data }
      expect(validateResponse(answer, request.type)).toEqual({ id: request.id, ok: true, data })
      expect(() => validateResponse({ ...answer, data: invalid }, request.type)).toThrow("protocol_violation")
    })
  }

  test("the test owner refuses unsupported operations and keeps malformed ones out of dispatch", async () => {
    const owner = await startOwner()
    const peer = await rawConnect(owner.stateDir)
    await rawHandshake(peer, owner.token)
    for (const { request, malformed } of requests) {
      peer.send({ ...request, ...malformed })
      expect(await peer.next()).toMatchObject({ id: request.id, ok: false, error: { code: "invalid_request" } })
      peer.send(request)
      expect(await peer.next()).toMatchObject({ id: request.id, ok: false, error: { code: "unsupported" } })
    }
    expect(owner.state.log).toEqual(requests.map(({ request }) => request.type))
  })
})
