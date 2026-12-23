import { expect, onTestFinished, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { LOOKUP_BUDGET_MS, REFRESH_SEND_BUDGET_MS } from "./refresh-attempt"
import { createSession } from "./session"
import { grant, memorySecrets, noOwnDevice, privateKeys, refusal, temporaryHome } from "./test-support"

const api = "https://session.example.test"
const recovery = "/v1/session/refresh-recovery"
const ordinary = "/v1/session/refresh"

function serve(handler: (request: Request) => Promise<Response>) {
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        expect(init?.redirect).toBe("error")
        const request = new Request(input, init)
        expect(new URL(request.url).origin).toBe(api)
        return handler(request)
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  )
  onTestFinished(() => fetcher.mockRestore())
}

test.each(["off", "observe", "missing-key", "unsupported", "wrong-origin", "stale", "redirect"] as const)(
  "%s: neither this call nor a later session replays an ambiguous refresh",
  async (mode) => {
    let presentations = 0
    let probes = 0
    serve(async (request) => {
      const body = await request.json()
      if (JSON.stringify(body).includes(grant.refreshToken)) {
        presentations++
        return new Response("{")
      }
      probes++
      expect(request.headers.has("idempotency-key")).toBe(false)
      expect(Object.keys(body)).toEqual(["challenge"])
      if (mode === "unsupported") return refusal("unknown", undefined, 404)
      if (mode === "redirect") throw new TypeError("redirect blocked")
      if (mode === "wrong-origin")
        return Response.json({ ...body, origin: "https://other.test", recovery: "lookup-v1" })
      if (mode === "stale") return Response.json({ challenge: "stale", origin: api, recovery: "lookup-v1" })
      return Response.json({ mode: mode === "missing-key" ? "on" : mode, enabled: false })
    })
    const store = memorySecrets().store(api)
    await store.write({ ...grant, ...privateKeys, accessTokenExpiresAt: "2000-01-01T00:00:00Z" })
    const home = await temporaryHome()
    const session = () => createSession({ api, store, home, beforeKeysDiscarded: async () => undefined })
    await expect(session().accessToken()).rejects.toThrow()
    await expect(session().accessToken()).rejects.toThrow()
    expect(presentations).toBe(1)
    expect(probes).toBe(mode === "redirect" ? 2 : 1)
    expect((await store.read())?.refreshState).toBe("uncertain")
  },
)

async function lostAnswer(failures: number, fault = "truncated") {
  const firstSend = { wallTimeMs: 1900000000000, continuousTimeMs: 1000, bootId: "boot" }
  let elapsed = 0
  const keys: (string | null)[] = []
  const journals: unknown[] = []
  const paths: string[] = []
  serve(async (request) => {
    const devices = noOwnDevice(request)
    if (devices) return devices
    const path = new URL(request.url).pathname
    const body = await request.json()
    paths.push(path)
    if (body.challenge) {
      expect(path).toBe(recovery)
      expect(request.headers.has("idempotency-key")).toBe(false)
      if (fault === "slow-probe") elapsed = LOOKUP_BUDGET_MS
      return Response.json({ challenge: body.challenge, origin: api, recovery: "lookup-v1" })
    }
    keys.push(request.headers.get("Idempotency-Key"))
    journals.push((await store.read())?.refreshAttempt)
    expect(body).toEqual(path === ordinary ? { refreshToken: grant.refreshToken } : { predecessor: grant.refreshToken })
    if (path === ordinary && fault === "timeout") {
      elapsed = 30_000
      throw new DOMException("full rotation timeout", "TimeoutError")
    }
    if (path === ordinary && fault === "reset") throw Object.assign(new Error("reset"), { code: "ECONNRESET" })
    if (path === recovery && fault === "rollback") return refusal("unauthorized", undefined, 401)
    if (path === recovery && fault === "terms" && keys.length === 2)
      return refusal("terms_not_accepted", undefined, 403)
    if (keys.length === 2 && fault === "unsent") throw Object.assign(new Error("offline"), { code: "ECONNREFUSED" })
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
  return { session, keys, journals, paths, firstSend, store, expire: () => (elapsed = LOOKUP_BUDGET_MS) }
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

test.each(["reset", "timeout"])("%s: only the recovery route receives the predecessor", async (fault) => {
  const w = await lostAnswer(1, fault)
  expect(await w.session().accessToken()).toBe(grant.accessToken)
  expect(w.paths).toEqual([ordinary, recovery, recovery])
  expect(w.keys[0]).toBe(w.keys[1])
})

test("a later session resumes the original journal after a proven unsent lookup", async () => {
  const w = await lostAnswer(2, "unsent")
  await expect(w.session().accessToken()).rejects.toMatchObject({ retryable: true })
  expect((await w.store.read())?.refreshAttempt).toEqual(w.journals[0])
  expect((await w.session().accessSnapshot())?.refreshToken).toBe("successor")
  expect(w.journals[2]).toEqual(w.journals[0])
  expect(w.paths).toEqual([ordinary, recovery, recovery, recovery, recovery])
  expect(w.keys).toEqual(Array(3).fill(w.keys[0]))
})

// #16992: a lookup refused with terms_not_accepted is not a refusal of the earlier send. The journal is kept as it was,
// so the sign-in survives and the same attempt resumes once the account accepts the current Terms.
test("a terms_not_accepted lookup keeps the journal and the same attempt resumes after acceptance", async () => {
  const w = await lostAnswer(1, "terms")
  await expect(w.session().accessToken()).rejects.toMatchObject({ code: "terms_not_accepted", status: 403 })
  const kept = await w.store.read()
  expect(kept).toMatchObject({ refreshToken: grant.refreshToken, refreshState: "uncertain" })
  expect(kept?.refreshAttempt).toEqual(w.journals[0])
  expect((await w.session().accessSnapshot())?.refreshToken).toBe("successor")
  expect(w.paths).toEqual([ordinary, recovery, recovery, recovery, recovery])
  expect(w.keys).toEqual(Array(3).fill(w.keys[0]))
})

test.each(["slow-probe", "rollback"])("%s cannot authorize another rotation", async (fault) => {
  const w = await lostAnswer(1, fault)
  await expect(w.session().accessToken()).rejects.toMatchObject({
    code: "refresh_recovery_expired",
    deviceRevoked: false,
  })
  expect(w.paths).toEqual(fault === "rollback" ? [ordinary, recovery, recovery] : [ordinary, recovery])
})

test("the lookup budget never extends the initial rotation send bound", async () => {
  const store = memorySecrets().store(api)
  await store.write({ ...grant, ...privateKeys, accessTokenExpiresAt: "2000-01-01T00:00:00Z" })
  let elapsed = 0
  let sends = 0
  serve(async () => {
    sends++
    return Response.json(grant)
  })
  const session = createSession({
    api,
    store,
    home: await temporaryHome(),
    beforeKeysDiscarded: async () => undefined,
    recoveryClock: async () => {
      const reading = { wallTimeMs: 1900000000000, continuousTimeMs: elapsed, bootId: "boot" }
      elapsed += REFRESH_SEND_BUDGET_MS
      return reading
    },
  })
  await expect(session.accessToken()).rejects.toMatchObject({ code: "refresh_recovery_expired" })
  expect(sends).toBe(0)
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
