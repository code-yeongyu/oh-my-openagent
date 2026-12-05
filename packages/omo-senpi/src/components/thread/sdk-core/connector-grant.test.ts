import { expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { verifyConnectorGrant } from "./connector-grant"
import { connectorFixture } from "./connector-grant.test-support"
import { readConnectorRegistration } from "./connector-registration"

const posix = test.if(process.platform !== "win32")

async function fixture() {
  const f = connectorFixture()
  const result = await readConnectorRegistration(f.store, f.binding)
  if (result.kind !== "registered") throw new Error("test registration unavailable")
  const { registration } = result
  const options = { registration, scope: "threads.create", minGeneration: 6, now: () => 1000_000 } as const
  const verify = (grant: string, patch: Partial<typeof options> = {}) =>
    verifyConnectorGrant({ ...options, ...patch, grant })
  return { ...f, options, verify }
}

posix("#given a signed grant #when the request is within both ceilings #then return only verified facts", async () => {
  const f = await fixture()
  expect(await verifyConnectorGrant({ ...f.options, grant: f.signed(), harness: "omo", preset: "ask" })).toEqual({
    kind: "verified",
    binding: f.binding,
    lead: f.claims.lead,
    device: "device",
    generation: 6,
    scopes: ["threads.create"],
    harnesses: ["omo"],
    preset: "read-only",
    expiresAt: 1300,
    auditId: "audit",
  })
  for (const request of [{ scope: "threads.read" }, { harness: "local" }, { preset: "auto" }] as const) {
    expect((await verifyConnectorGrant({ ...f.options, grant: f.signed(), ...request })).kind).toBe("refused")
  }
})

posix(
  "#given an admitted high floor #when a valid older generation arrives #then name only the trusted floor",
  async () => {
    const f = await fixture()
    const minGeneration = Number.MAX_SAFE_INTEGER
    expect(await verifyConnectorGrant({ ...f.options, grant: f.signed(), minGeneration })).toEqual({
      kind: "refused",
      reason: "generation_below_floor",
      minGeneration,
    })
    for (const floor of [NaN, -1, 1.5, Infinity, undefined]) {
      const result = await verifyConnectorGrant({ ...f.options, grant: f.signed(), minGeneration: Number(floor) })
      expect(result.kind).toBe("refused")
    }
  },
)

posix("#given rotation #when the owner changes registered kids #then only current signatures verify", async () => {
  const f = await fixture()
  const next = generateKeyPairSync("ed25519")
  const newKey = { kid: "second", public_key: next.publicKey.export({ format: "jwk" }).x }
  const token = f.signed(f.claims, { ...f.header, kid: newKey.kid }, next.privateKey)
  expect((await f.verify(token)).kind).toBe("refused")
  for (const keys of [[...f.document.keys, newKey], [newKey]]) {
    f.write({ ...f.document, keys })
    const result = await readConnectorRegistration(f.store, f.binding)
    if (result.kind !== "registered") throw new Error("rotation registration unavailable")
    const { registration } = result
    expect((await f.verify(token, { registration })).kind).toBe("verified")
    expect((await f.verify(f.signed(), { registration })).kind).toBe(keys.length === 2 ? "verified" : "refused")
  }
})

posix(
  "#given unverified bytes #when verifying #then framing, signature and protected header precede clock use",
  async () => {
    const f = await fixture()
    const token = f.signed()
    let clockReads = 0
    const now = () => {
      clockReads++
      return 1000_000
    }
    for (const invalid of [
      "",
      token + ".",
      token + "=",
      "A".repeat(20_000),
      f.signed(f.claims, f.header, generateKeyPairSync("ed25519").privateKey),
      ...[{ alg: "HS256" }, { typ: "JWT" }, { kid: "unknown" }, { kid: undefined }, { jwk: {} }].map((p) =>
        f.signed(f.claims, { ...f.header, ...p }),
      ),
      f.signed(f.claims, JSON.stringify(f.header).replace('"kid":', '"kid":"other","kid":')),
    ]) {
      expect((await verifyConnectorGrant({ ...f.options, now, grant: invalid })).kind).toBe("refused")
    }
    expect(clockReads).toBe(0)
  },
)

posix(
  "#given signed claims #when malformed or outside registration #then do not return an admitted generation",
  async () => {
    const f = await fixture()
    for (const patch of [
      { iss: "foreign" },
      { aud: ["omo-thread-host:realm-local"] },
      { aud: "omo-thread-host:foreign" },
      { sub: "other" },
      { lead: { id: "role" } },
      { lead: { ...f.claims.lead, extra: true } },
      { dev: 5 },
      { jti: undefined },
      { extra: true },
      { gen: "6" },
      { gen: Number.MAX_SAFE_INTEGER + 1 },
      { gen: -1 },
      { gen: 6.5 },
      { scp: ["threads.close"] },
      { scp: ["threads.list"] },
      { har: ["unknown"] },
      { pre: "auto" },
      { scp: ["threads.create", "threads.create"] },
      { har: [null] },
      { exp: "1300" },
      { iat: 999.5 },
      { exp: 1000 },
      { exp: 999 },
      { exp: 1601 },
      { iat: 1061 },
      { iat: 600, exp: 940 },
    ]) {
      const result = await f.verify(f.signed({ ...f.claims, gen: Number.MAX_SAFE_INTEGER, ...patch }))
      expect(result).toEqual({ kind: "refused", reason: "invalid_grant" })
    }
    const duplicate = JSON.stringify(f.claims).replace('"gen":6', '"gen":4,"g\\u0065n":6')
    expect((await f.verify(f.signed(duplicate))).kind).toBe("refused")
    expect((await f.verify(f.signed(), { now: () => NaN })).kind).toBe("refused")
    for (const patch of [{ exp: 1600 }, { iat: 1060 }, { iat: 600, exp: 941 }]) {
      expect((await f.verify(f.signed({ ...f.claims, ...patch }))).kind).toBe("verified")
    }
  },
)
