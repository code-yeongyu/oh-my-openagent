import { describe, expect, test } from "bun:test"
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto"
import { signWithDeviceKey } from "./device-invite"
import { type MintAnswer, mintDeviceInvite, spendEnrollmentGrant } from "./device-invite-mint"
import { serviceRefusal } from "./protocol"
import { requestApi } from "./protocol-request"
import { fakeApi, refusal } from "./test-support"

// The inviting device's mint (#14368) against a fake account service on loopback: the assertion verifies under the
// device's registered key over the contract's seven lines, and every typed refusal of the service's mint route reads as
// its own code.

const ISSUER = "https://auth.example.test"
const NOW = Date.parse("2030-01-01T00:00:00Z")
const INVITE = `dit1.YWNjLTE.${"i".repeat(43)}`
const body = { signingKey: "N".repeat(43), platform: "linux", name: "box" } as const

const signing = generateKeyPairSync("ed25519")
const privateKey = signing.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")
const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
const token = (claims: Record<string, unknown>) => `${segment({ alg: "EdDSA" })}.${segment(claims)}.signature`
const deviceToken = token({ iss: ISSUER, acc: "acc-1", dev: "dev-1", sub: "user-1" })

const grantBody = { ...body, grant: "grant-1", session: "01a229e9-32f8-7629-b517-601149b3ab95", provider: "instabox" }

async function mint(answer: () => Response, accessToken = deviceToken, spend = false) {
  const sent: { path: string; body: Record<string, unknown>; authorization: string | null }[] = []
  const api = fakeApi(async (request) => {
    sent.push({
      path: new URL(request.url).pathname,
      body: (await request.json()) as Record<string, unknown>,
      authorization: request.headers.get("authorization"),
    })
    return answer()
  })
  const session = {
    accessToken: async () => accessToken,
    request: (path: string, init: RequestInit) => requestApi(api, path, init),
  }
  const options = {
    sign: (text: string) => signWithDeviceKey(privateKey, text),
    refusalOf: serviceRefusal,
    now: () => NOW,
  }
  const result = await (spend
    ? spendEnrollmentGrant(session, grantBody, options)
    : mintDeviceInvite(session, body, options))
  return { result, sent }
}

const verifies = (signature: unknown, lines: readonly string[]): boolean =>
  verify(
    null,
    Buffer.from(lines.join("\n")),
    createPublicKey(signing.privateKey),
    Buffer.from(String(signature), "base64url"),
  )

describe("mintDeviceInvite", () => {
  test("#given a device token #when it mints #then the assertion verifies over the contract's seven lines and the invite comes back", async () => {
    const { result, sent } = await mint(() =>
      Response.json({ invite: INVITE, expiresAt: "2030-01-01T00:05:00Z" }, { status: 201 }),
    )
    expect(result).toEqual({ kind: "minted", invite: INVITE, issuer: ISSUER })
    const [request] = sent
    if (request === undefined) throw new Error("no mint request reached the service")
    expect(request.authorization).toBe(`Bearer ${deviceToken}`)
    const { iat, jti, signature, ...rest } = request.body
    expect(rest).toEqual(body)
    expect(iat).toBe(NOW / 1000)
    expect(String(jti)).toMatch(/^[A-Za-z0-9_-]{16,128}$/)
    const bodyHash = createHash("sha256").update(`${body.signingKey}\n${body.platform}\n${body.name}`).digest("hex")
    expect(
      verifies(signature, ["omo-device-invite-mint/v1", ISSUER, "acc-1", "dev-1", String(iat), String(jti), bodyHash]),
    ).toBe(true)
  })

  test("#given an access token that names no device #when it mints #then not_a_machine_device and nothing is sent", async () => {
    const { result, sent } = await mint(() => Response.json({}), token({ iss: ISSUER, acc: "acc-1" }))
    expect(result).toEqual({ kind: "refused", code: "not_a_machine_device" })
    expect(sent).toEqual([])
  })

  test("#given an access token whose issuer is http and not the loopback test origin #when it mints #then nothing is signed or sent", async () => {
    const { result, sent } = await mint(
      () => Response.json({}),
      token({ iss: "http://auth.example.test", acc: "acc-1", dev: "dev-1" }),
    )
    expect(result).toEqual({ kind: "refused", code: "invalid_response", details: { code: "token_claims" } })
    expect(sent).toEqual([])
  })

  const withRetryAfter = () => {
    const limited = refusal("rate_limited", undefined, 429)
    limited.headers.set("retry-after", "120")
    return limited
  }
  const cases: readonly (readonly [string, () => Response, MintAnswer])[] = [
    ["invites switched off", () => refusal("not_available", undefined, 403), { kind: "refused", code: "invites_off" }],
    [
      "no verified address",
      () => refusal("forbidden", { reason: "email_unverified" }, 403),
      { kind: "refused", code: "email_unverified" },
    ],
    [
      "a mint rate limit",
      withRetryAfter,
      { kind: "refused", code: "rate_limited", details: { retryAfterSeconds: 120 } },
    ],
    [
      "the device limit",
      () => refusal("entitlement_required", { reason: "device_limit", used: 3, limit: 3 }, 402),
      { kind: "refused", code: "device_limit", details: { used: 3, limit: 3 } },
    ],
    ["a key the account knows", () => refusal("conflict", undefined, 409), { kind: "refused", code: "key_known" }],
    [
      "a signed-out inviter",
      () => refusal("device_revoked", undefined, 401),
      { kind: "refused", code: "device_revoked" },
    ],
    [
      "a browser or managed caller",
      () => refusal("forbidden", undefined, 403),
      { kind: "refused", code: "not_a_machine_device" },
    ],
    ["the beta gate", () => refusal("access_not_open", undefined, 403), { kind: "refused", code: "access_not_open" }],
    [
      "a clock off",
      () => refusal("clock_skew", { reason: "clock_skew", serverTime: 1 }, 400),
      { kind: "refused", code: "clock_skew" },
    ],
    ["routes closed", () => refusal("not_found", undefined, 404), { kind: "refused", code: "invites_unavailable" }],
    ["an expired token", () => refusal("unauthorized", undefined, 401), { kind: "refused", code: "signed_out" }],
    [
      "a service failure",
      () => refusal("internal", undefined, 503),
      { kind: "refused", code: "accounts_unreachable", details: { status: 503 } },
    ],
  ]
  test.each(cases)(
    "#given the service answers %s #when it mints #then the typed answer",
    async (_case, answer, expected) => {
      const { result } = await mint(answer)
      expect(result).toEqual(expected)
    },
  )
})

// Wire contract (omo-service enrollment-grant-spend.ts, agent-skills#309): the spend goes to its own route, signed over
// the grant spend domain whose body digest names the grant, the session and the provider; a grant's refusals read as
// their own codes, and the plain mint's refusals apply to it too.
describe("spendEnrollmentGrant", () => {
  test("#given a device token and a grant #when it spends #then POST /v1/device-invites/grant carries the grant body and verifies over the spend transcript", async () => {
    const { result, sent } = await mint(
      () => Response.json({ invite: INVITE, expiresAt: "2030-01-01T00:05:00Z" }, { status: 201 }),
      deviceToken,
      true,
    )
    expect(result).toEqual({ kind: "minted", invite: INVITE, issuer: ISSUER })
    const [request] = sent
    if (request === undefined) throw new Error("no spend request reached the service")
    expect(request.path).toBe("/v1/device-invites/grant")
    expect(request.authorization).toBe(`Bearer ${deviceToken}`)
    const { iat, jti, signature, ...rest } = request.body
    expect(rest).toEqual(grantBody)
    const bodyHash = createHash("sha256")
      .update([body.signingKey, body.platform, body.name, "grant-1", grantBody.session, "instabox"].join("\n"))
      .digest("hex")
    const lines = ["omo-enrollment-grant-spend/v1", ISSUER, "acc-1", "dev-1", String(iat), String(jti), bodyHash]
    expect(verifies(signature, lines)).toBe(true)
    expect(verifies(signature, ["omo-device-invite-mint/v1", ...lines.slice(1)])).toBe(false)
  })

  // The LEAD's condition B: the service verifies a spend with the spending device's registered key, for the acc and dev
  // its token names, so a body signed by any other device's key spends nothing.
  test("#given a service that verifies spends with this device's registered key #when another device's key signs the body #then nothing is minted, while this device's key mints", async () => {
    const registered = createPublicKey(signing.privateKey)
    const otherKey = generateKeyPairSync("ed25519")
      .privateKey.export({ format: "der", type: "pkcs8" })
      .toString("base64")
    const spendWith = async (key: string) => {
      const api = fakeApi(async (request) => {
        const { iat, jti, signature, ...spent } = (await request.json()) as Record<string, unknown>
        const digest = createHash("sha256")
          .update(
            [
              spent["signingKey"],
              spent["platform"],
              spent["name"],
              spent["grant"],
              spent["session"],
              spent["provider"] ?? "",
            ].join("\n"),
          )
          .digest("hex")
        const lines = ["omo-enrollment-grant-spend/v1", ISSUER, "acc-1", "dev-1", String(iat), String(jti), digest]
        const valid =
          request.headers.get("authorization") === `Bearer ${deviceToken}` &&
          verify(null, Buffer.from(lines.join("\n")), registered, Buffer.from(String(signature), "base64url"))
        return valid
          ? Response.json({ invite: INVITE, expiresAt: "2030-01-01T00:05:00Z" }, { status: 201 })
          : refusal("forbidden", undefined, 403)
      })
      const session = {
        accessToken: async () => deviceToken,
        request: (path: string, init: RequestInit) => requestApi(api, path, init),
      }
      return spendEnrollmentGrant(session, grantBody, {
        sign: (text) => signWithDeviceKey(key, text),
        refusalOf: serviceRefusal,
        now: () => NOW,
      })
    }
    expect(await spendWith(otherKey)).toEqual({ kind: "refused", code: "not_a_machine_device" })
    expect(await spendWith(privateKey)).toEqual({ kind: "minted", invite: INVITE, issuer: ISSUER })
  })

  const grant = (detail: Record<string, unknown>) => () =>
    refusal("forbidden", { reason: "enrollment_grant", ...detail }, 403)
  const cases: readonly (readonly [string, () => Response, MintAnswer])[] = [
    ["an unknown grant", grant({ refusal: "unknown" }), { kind: "refused", code: "grant_unknown" }],
    ["a revoked grant", grant({ refusal: "revoked" }), { kind: "refused", code: "grant_revoked" }],
    ["an expired grant", grant({ refusal: "expired" }), { kind: "refused", code: "grant_expired" }],
    [
      "a spent grant",
      grant({ refusal: "exhausted", used: 2, limit: 2 }),
      { kind: "refused", code: "grant_exhausted", details: { used: 2, limit: 2 } },
    ],
    [
      "a name off the prefix",
      grant({ refusal: "name_prefix", namePrefix: "agent-" }),
      { kind: "refused", code: "grant_name_prefix", details: { namePrefix: "agent-" } },
    ],
    ["another provider", grant({ refusal: "provider" }), { kind: "refused", code: "grant_provider" }],
    [
      "a revoke's refusal on a spend",
      grant({ refusal: "not_spender" }),
      { kind: "refused", code: "invalid_response", details: { code: "forbidden" } },
    ],
    [
      "the device limit, as on any mint",
      () => refusal("entitlement_required", { reason: "device_limit", used: 3, limit: 3 }, 402),
      { kind: "refused", code: "device_limit", details: { used: 3, limit: 3 } },
    ],
  ]
  test.each(cases)(
    "#given the service answers %s #when it spends #then the typed answer",
    async (_case, answer, expected) => {
      const { result } = await mint(answer, deviceToken, true)
      expect(result).toEqual(expected)
    },
  )
})
