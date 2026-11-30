import { describe, expect, test } from "bun:test"
import { enrollmentGrantPrefix, type GrantDeviceRevokeAnswer, revokeGrantDevice } from "./enrollment-grant"
import { serviceRefusal } from "./protocol"
import { requestApi } from "./protocol-request"
import { fakeApi, refusal } from "./test-support"

// The grant reads past the spend (agent-skills#309) against a fake account service on loopback: the name prefix the
// account lists for a grant, and the scoped revoke, whose body must carry the very session string the spend signed.

const SESSION = "01a229e9-32f8-7629-b517-601149b3ab95"

function service(answer: (request: Request) => Response) {
  const sent: { method: string; path: string; body: unknown; authorization: string | null }[] = []
  const api = fakeApi(async (request) => {
    const text = await request.text()
    sent.push({
      method: request.method,
      path: new URL(request.url).pathname,
      body: text === "" ? undefined : JSON.parse(text),
      authorization: request.headers.get("authorization"),
    })
    return answer(request)
  })
  const session = {
    accessToken: async () => "device-access-token",
    request: (path: string, init: RequestInit) => requestApi(api, path, init),
  }
  return { session, sent }
}

describe("enrollmentGrantPrefix", () => {
  test("#given the account lists the grant #when its prefix is read #then the listed prefix, and none for a grant it does not list", async () => {
    const { session } = service(() =>
      Response.json({
        devices: [],
        browsers: [],
        enrollmentGrants: [{ id: "grant-1", namePrefix: "agent-", maxDevices: 2, enrolled: 0 }],
      }),
    )
    expect(await enrollmentGrantPrefix(session, "grant-1")).toBe("agent-")
    expect(await enrollmentGrantPrefix(session, "grant-2")).toBeUndefined()
  })
})

describe("revokeGrantDevice", () => {
  test("#given a device enrolled under a grant #when it is revoked #then the scoped route gets the spend's session and answers revoked", async () => {
    const { session, sent } = service(() => new Response(null, { status: 204 }))
    const answer = await revokeGrantDevice(
      session,
      { grant: "grant-1", deviceId: "dev/new", session: SESSION },
      serviceRefusal,
    )
    expect(answer).toEqual({ kind: "revoked" })
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/v1/account/enrollment-grants/grant-1/devices/dev%2Fnew/revoke",
        body: { session: SESSION },
        authorization: "Bearer device-access-token",
      },
    ])
  })

  const cases: readonly (readonly [string, () => Response, GrantDeviceRevokeAnswer])[] = [
    [
      "another spender or session",
      () => refusal("forbidden", { reason: "enrollment_grant", refusal: "not_spender" }, 403),
      { kind: "refused", code: "not_spender" },
    ],
    [
      "an unknown grant",
      () => refusal("forbidden", { reason: "enrollment_grant", refusal: "unknown" }, 403),
      { kind: "refused", code: "grant_unknown" },
    ],
    ["no such device", () => refusal("not_found", undefined, 404), { kind: "refused", code: "not_found" }],
    ["a signed-out caller", () => refusal("unauthorized", undefined, 401), { kind: "refused", code: "signed_out" }],
    [
      "a service failure",
      () => refusal("internal", undefined, 503),
      { kind: "refused", code: "accounts_unreachable", details: { status: 503 } },
    ],
  ]
  test.each(cases)(
    "#given the service answers %s #when it revokes #then the typed answer",
    async (_case, answer, expected) => {
      const { session } = service(answer)
      expect(
        await revokeGrantDevice(session, { grant: "grant-1", deviceId: "dev-new", session: SESSION }, serviceRefusal),
      ).toEqual(expected)
    },
  )
})
