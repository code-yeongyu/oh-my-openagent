import { describe, expect, test } from "bun:test"
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto"
import { signWithDeviceKey } from "./device-invite"
import { type MintAnswer, mintDeviceInvite } from "./device-invite-mint"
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

async function mint(answer: () => Response, accessToken = deviceToken) {
  const sent: { body: Record<string, unknown>; authorization: string | null }[] = []
  const api = fakeApi(async (request) => {
    sent.push({
      body: (await request.json()) as Record<string, unknown>,
      authorization: request.headers.get("authorization"),
    })
    return answer()
  })
  const session = {
    accessToken: async () => accessToken,
    request: (path: string, init: RequestInit) => requestApi(api, path, init),
  }
  const result = await mintDeviceInvite(session, body, {
    sign: (text) => signWithDeviceKey(privateKey, text),
    refusalOf: serviceRefusal,
    now: () => NOW,
  })
  return { result, sent }
}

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
    const transcript = ["omo-device-invite-mint/v1", ISSUER, "acc-1", "dev-1", String(iat), String(jti), bodyHash].join(
      "\n",
    )
    const publicKey = createPublicKey(signing.privateKey)
    expect(verify(null, Buffer.from(transcript), publicKey, Buffer.from(String(signature), "base64url"))).toBe(true)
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
