import { describe, expect, test } from "bun:test"
import { createHash, createPublicKey, verify } from "node:crypto"
import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { createSession } from "../../account-core/src/session"
import { currentUserSid } from "../../device-service-core/src/local-api/dacl"
import { verifyExactDacl } from "../../device-service-core/src/release/windows-dacl"
import { fakeApi, grant, memorySecrets, refusal, temporaryHome } from "../../account-core/src/test-support"
import { ACCOUNT_EXIT } from "../account-cli"
import { runSignInVerb, type SignInEvent } from "../account-sign-in"

// The invite route of `omo account sign-in` (#14368) against a fake account service that holds one unspent invite: it
// checks the redeem proof over the contract's eight lines, admits or refuses as the service's redeem route does, and
// spends the invite only on success. The invite is a canary: it may reach the service's redeem body and nothing else.

const ISSUER = "https://auth.example.test"
const INVITE = `dit1.YWNjLTE.${"c".repeat(43)}`
const DIGEST = "d".repeat(64)
const NOW = Date.parse("2030-01-01T00:00:00Z")

type Admission = "enroll" | "device_limit" | "machine_exists" | "ticket_refused" | "clock_skew" | "closed" | "garbled"

function account(options: { readonly machineIdentity?: boolean; readonly apiBaseUrl?: string } = {}) {
  const state = { admission: "enroll" as Admission, spent: false, proofs: [] as boolean[] }
  const bodies: { path: string; text: string }[] = []
  const api = fakeApi(async (request) => {
    const path = new URL(request.url).pathname
    const text = request.method === "POST" ? await request.text() : ""
    bodies.push({ path, text })
    if (path === "/v1/health")
      return Response.json(
        options.machineIdentity === true ? { capabilities: { machineIdentity: "hardware-digest-v1" } } : { ok: true },
      )
    // The service's discovery document names its API base URL, which is every token's issuer.
    if (path === "/.well-known/omo-service")
      return Response.json({ issuer: "https://clerk.example.test", apiBaseUrl: options.apiBaseUrl ?? ISSUER })
    if (path !== "/v1/device-invites/redeem") return refusal("not_found", undefined, 404)
    if (state.admission === "closed") return refusal("not_found", undefined, 404)
    const asked = JSON.parse(text) as Record<string, string | number>
    const transcript = [
      "omo-device-invite-redeem/v1",
      ISSUER,
      createHash("sha256").update(String(asked["invite"])).digest("hex"),
      String(asked["iat"]),
      String(asked["jti"]),
      String(asked["machineDigest"] ?? ""),
      String(asked["signingKey"]),
      String(asked["sealingKey"]),
    ].join("\n")
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: String(asked["signingKey"]) }, format: "jwk" })
    const proven = verify(null, Buffer.from(transcript), key, Buffer.from(String(asked["proof"]), "base64url"))
    state.proofs.push(proven)
    if (!proven || asked["invite"] !== INVITE || state.spent)
      return refusal("forbidden", { reason: "ticket_refused" }, 403)
    switch (state.admission) {
      case "device_limit":
        return refusal("entitlement_required", { reason: "device_limit", used: 3, limit: 3 }, 402)
      case "machine_exists":
        return refusal("machine_exists", { reason: "machine_exists", deviceId: "dev-old" }, 409)
      case "ticket_refused":
        return refusal("forbidden", { reason: "ticket_refused" }, 403)
      case "clock_skew":
        return refusal("clock_skew", { reason: "clock_skew", serverTime: 1 }, 400)
      case "garbled":
        return Response.json({ unexpected: INVITE })
      default:
        state.spent = true
        return Response.json(grant)
    }
  })
  return { api, state, bodies }
}

async function machine(api: string) {
  const home = await temporaryHome()
  const secrets = memorySecrets()
  const store = secrets.store(api)
  const output: string[] = []
  const errors: string[] = []
  const setups: string[] = []
  const run = async (options: unknown) => {
    const before = output.length
    const code = await runSignInVerb(
      {
        api,
        store,
        home,
        session: createSession({ api, store, home, beforeKeysDiscarded: async () => undefined }),
        setUpDeviceService: async () => {
          setups.push("setup")
          return "on"
        },
        readStdin: async () => JSON.stringify(options),
        output: (line) => output.push(line),
        error: (line) => errors.push(line),
        now: () => NOW,
        machineDigest: async () => DIGEST,
      },
      ["--stdin"],
    )
    return { code, events: output.slice(before).map((line) => JSON.parse(line) as SignInEvent) }
  }
  return { home, store, output, errors, setups, run }
}

// What the pending private keys carry on this platform (#15784): an exact protected DACL for this user on Windows, where
// mode bits restrict nothing, and mode 0600 elsewhere.
const ownerOnly = async (path: string): Promise<boolean> =>
  process.platform === "win32"
    ? verifyExactDacl(path, await currentUserSid(), "file")
    : ((await stat(path)).mode & 0o777) === 0o600

const keysStep = { via: "invite", step: "keys", deviceName: "box" }
const redeemStep = { via: "invite", invite: INVITE, issuer: ISSUER }

describe("omo account sign-in via invite", () => {
  test("#given the keys step then the redeem #when the service admits #then invite_keys, a verified proof, the credential stored and signed_in", async () => {
    const service = account()
    const box = await machine(service.api)
    const keys = await box.run(keysStep)
    expect(keys.code).toBe(ACCOUNT_EXIT.ok)
    const [reported] = keys.events
    expect(reported).toMatchObject({ event: "invite_keys", name: "box" })
    const pending = await readdir(join(box.home, ".omo", "device-invite"))
    expect(pending).toHaveLength(1)
    expect(await ownerOnly(join(box.home, ".omo", "device-invite", pending[0] ?? ""))).toBe(true)
    const redeemed = await box.run(redeemStep)
    expect(redeemed.code).toBe(ACCOUNT_EXIT.ok)
    expect(redeemed.events).toEqual([
      { event: "signed_in", api: service.api, device: grant.device, deviceService: "on" },
    ])
    expect(service.state).toMatchObject({ spent: true, proofs: [true] })
    const stored = await box.store.read()
    expect(stored?.device.id).toBe(grant.device.id)
    const sent = JSON.parse(service.bodies.find((body) => body.path === "/v1/device-invites/redeem")?.text ?? "{}")
    expect(reported?.event === "invite_keys" && sent.signingKey === reported.signingKey).toBe(true)
    expect(sent.machineDigest).toBeUndefined()
    expect(await readdir(join(box.home, ".omo", "device-invite"))).toEqual([])
    expect(box.setups).toEqual(["setup"])
  })

  test("#given a service that advertises machine identity #when it redeems #then the digest is sent and covered by the proof", async () => {
    const service = account({ machineIdentity: true })
    const box = await machine(service.api)
    await box.run(keysStep)
    expect((await box.run(redeemStep)).code).toBe(ACCOUNT_EXIT.ok)
    const sent = JSON.parse(service.bodies.find((body) => body.path === "/v1/device-invites/redeem")?.text ?? "{}")
    expect(sent.machineDigest).toBe(DIGEST)
    expect(service.state.proofs).toEqual([true])
  })

  test("#given the device limit at redeem #when a slot is freed and it redeems again #then the first answer is typed and the same invite enrolls", async () => {
    const service = account()
    const box = await machine(service.api)
    await box.run(keysStep)
    service.state.admission = "device_limit"
    const limited = await box.run(redeemStep)
    expect(limited.code).toBe(ACCOUNT_EXIT.failed)
    expect(limited.events).toMatchObject([{ event: "refused", code: "device_limit", details: { used: 3, limit: 3 } }])
    expect(service.state.spent).toBe(false)
    service.state.admission = "enroll"
    expect((await box.run(redeemStep)).code).toBe(ACCOUNT_EXIT.ok)
    expect(service.state.spent).toBe(true)
  })

  const refusals: readonly (readonly [Admission, Record<string, unknown>])[] = [
    ["machine_exists", { code: "machine_exists", details: { deviceId: "dev-old" } }],
    ["ticket_refused", { code: "invite_refused" }],
    ["clock_skew", { code: "clock_skew" }],
    ["closed", { code: "invites_unavailable" }],
    ["garbled", { code: "internal_error" }],
  ]
  test.each(refusals)(
    "#given the service answers %s #when it redeems #then a typed refusal, nothing stored, the invite unspent",
    async (admission, expected) => {
      const service = account()
      const box = await machine(service.api)
      await box.run(keysStep)
      service.state.admission = admission
      const refused = await box.run(redeemStep)
      expect(refused.events).toMatchObject([{ event: "refused", ...expected }])
      expect(service.state.spent).toBe(false)
      expect(await box.store.read()).toBeNull()
    },
  )

  test("#given an issuer that is not this service's own #when it redeems #then issuer_mismatch, no redeem is sent and nothing is stored", async () => {
    const service = account({ apiBaseUrl: "https://api.other.example.test/v1" })
    const box = await machine(service.api)
    await box.run(keysStep)
    const refused = await box.run(redeemStep)
    expect(refused.events).toMatchObject([{ event: "refused", code: "issuer_mismatch" }])
    expect(service.bodies.some((body) => body.path === "/v1/device-invites/redeem")).toBe(false)
    expect(service.bodies.some((body) => body.text.includes(INVITE))).toBe(false)
    expect(await box.store.read()).toBeNull()
  })

  test("#given an http issuer that is not the loopback test origin #when it redeems #then issuer_mismatch and no request at all", async () => {
    const service = account()
    const box = await machine(service.api)
    await box.run(keysStep)
    const before = service.bodies.length
    const refused = await box.run({ via: "invite", invite: INVITE, issuer: "http://auth.example.test" })
    expect(refused.events).toMatchObject([{ event: "refused", code: "issuer_mismatch" }])
    expect(service.bodies.length).toBe(before)
  })

  test("#given no keys step first #when it redeems #then invite_keys_missing and no request names the invite", async () => {
    const service = account()
    const box = await machine(service.api)
    const refused = await box.run(redeemStep)
    expect(refused.events).toMatchObject([{ event: "refused", code: "invite_keys_missing" }])
    expect(service.bodies.some((body) => body.text.includes(INVITE))).toBe(false)
  })

  test("#given every route a run takes #when stdout, stderr and the requests are scanned #then the invite is only in the redeem body", async () => {
    const lines: string[] = []
    const requests: { path: string; text: string }[] = []
    for (const admission of ["enroll", "device_limit", "ticket_refused", "garbled"] as const) {
      const service = account()
      const box = await machine(service.api)
      await box.run(keysStep)
      service.state.admission = admission
      await box.run(redeemStep)
      lines.push(...box.output, ...box.errors)
      requests.push(...service.bodies)
    }
    expect(lines.filter((line) => line.includes(INVITE))).toEqual([])
    expect([...new Set(requests.filter((body) => body.text.includes(INVITE)).map((body) => body.path))]).toEqual([
      "/v1/device-invites/redeem",
    ])
  })

  test("#given a malformed invite on stdin #when it runs #then usage, and neither the line nor the invite is echoed", async () => {
    const service = account()
    const box = await machine(service.api)
    const run = await box.run({ via: "invite", invite: `${INVITE}!`, issuer: ISSUER })
    expect(run.code).toBe(ACCOUNT_EXIT.invalid)
    expect(box.output).toEqual([])
    expect(box.errors.some((line) => line.includes(INVITE))).toBe(false)
    expect(service.bodies).toEqual([])
  })
})
