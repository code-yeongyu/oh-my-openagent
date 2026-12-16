import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { REFRESH_SEND_BUDGET_MS } from "./refresh-attempt"
import { createSession } from "./session"
import { fakeApi, grant, memorySecrets, noOwnDevice, privateKeys, temporaryHome } from "./test-support"

async function lostAnswer(failures: number) {
  const firstSend = { wallTimeMs: 1900000000000, continuousTimeMs: 1000, bootId: "boot" }
  let elapsed = 0
  const keys: (string | null)[] = []
  const journals: unknown[] = []
  const api = fakeApi(async (request) => {
    const devices = noOwnDevice(request)
    if (devices) return devices
    keys.push(request.headers.get("Idempotency-Key"))
    journals.push((await store.read())?.refreshAttempt)
    expect(await request.json()).toEqual({ refreshToken: grant.refreshToken })
    if (keys.length <= failures) return new Response("{", { status: 200 })
    return Response.json({ ...grant, refreshToken: "successor" })
  })
  const store = memorySecrets().store(api)
  await store.write({ ...grant, ...privateKeys, accessTokenExpiresAt: "2000-01-01T00:00:00Z" })
  const home = await temporaryHome()
  const session = () =>
    createSession({
      api,
      store,
      home,
      beforeKeysDiscarded: async () => undefined,
      recoveryClock: async () => ({ ...firstSend, continuousTimeMs: firstSend.continuousTimeMs + elapsed }),
    })
  return { session, keys, journals, firstSend, store, expire: () => (elapsed = REFRESH_SEND_BUDGET_MS) }
}

test("a lost reply automatically retries the persisted key and commits only the successor", async () => {
  const w = await lostAnswer(1)
  expect(await w.session().accessToken()).toBe(grant.accessToken)
  expect(w.keys[0]).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(w.keys).toEqual([w.keys[0], w.keys[0]])
  expect(w.journals[0]).toMatchObject({
    idempotencyKey: w.keys[0],
    firstSend: w.firstSend,
    refreshTokenHash: createHash("sha256").update(grant.refreshToken).digest("hex"),
  })
  expect(w.journals[1]).toEqual(w.journals[0])
  const stored = await w.store.read()
  expect(stored?.refreshToken).toBe("successor")
  expect(stored?.refreshAttempt).toBeUndefined()
  expect(stored?.refreshState).toBeUndefined()
})

test("a later session resumes the same attempt within budget", async () => {
  const w = await lostAnswer(2)
  await expect(w.session().accessToken()).rejects.toMatchObject({ retryable: true })
  expect((await w.session().accessSnapshot())?.refreshToken).toBe("successor")
  expect(w.keys).toEqual(Array(3).fill(w.keys[0]))
})

test("continuous time at the send budget ends recovery without another send", async () => {
  const w = await lostAnswer(2)
  await expect(w.session().accessToken()).rejects.toMatchObject({ retryable: true })
  w.expire()
  await expect(w.session().accessToken()).rejects.toMatchObject({
    code: "refresh_recovery_expired",
    deviceRevoked: false,
  })
  expect(w.keys).toHaveLength(2)
})
