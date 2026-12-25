// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  buildPushPayload,
  createPushStore,
  evaluatePushTrigger,
  handlePushRoute,
  isNeedsYouStatus,
  legacyPushStorePath,
  loadPushSubscriptions,
  NEEDS_YOU_STATUSES,
  onNeedYou,
  PUSH_DEDUPE_WINDOW_MS,
  pushStorePath,
  pushSubscriptionId,
  shouldFire,
  subscribePush,
  unsubscribePush,
  type PushPayload,
  type PushSenderPort,
  type PushSubscription,
  type PushTransition,
} from "../src/daemon/push.ts"

const T0 = Date.parse("2026-01-01T00:00:00.000Z")
const T0_ISO = "2026-01-01T00:00:00.000Z"
const T1 = Date.parse("2026-01-01T01:00:00.000Z")
const T1_ISO = "2026-01-01T01:00:00.000Z"

const ENDPOINT = "https://push.example.com/send/SECRET_PATH_TOKEN_12345"
const ENDPOINT_PATH_SENTINEL = "SECRET_PATH_TOKEN_12345"
const OTHER_ENDPOINT = "https://push.example.org/other/OTHER_PATH_TOKEN_999"
const OTHER_PATH_SENTINEL = "OTHER_PATH_TOKEN_999"
const SENTINEL_P256DH = "SENTINEL_P256DH_0123456789abcdef"
const SENTINEL_AUTH = "SENTINEL_AUTH_SECRET_0123456789"
const ROTATED_P256DH = "ROTATED_P256DH_fedcba9876543210"
const ROTATED_AUTH = "ROTATED_AUTH_SECRET_9876543210"

function sentinelKeys() {
  return { p256dh: SENTINEL_P256DH, auth: SENTINEL_AUTH }
}

function expectNoSecrets(serialized: string): void {
  for (const secret of [
    SENTINEL_P256DH,
    SENTINEL_AUTH,
    ROTATED_P256DH,
    ROTATED_AUTH,
    ENDPOINT_PATH_SENTINEL,
    OTHER_PATH_SENTINEL,
    ENDPOINT,
    OTHER_ENDPOINT,
  ]) {
    expect(serialized).not.toContain(secret)
  }
}

function captureThrow(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error("expected the call to throw, but it returned")
}

describe("push store", () => {
  let agentDir = ""
  let nowMs = T0

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-push-"))
    nowMs = T0
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given pushStorePath and legacyPushStorePath #when derived #then dori/push/subscriptions.json under the given dir", () => {
    // pushStorePath now takes a dataDir; legacyPushStorePath takes an agentDir.
    // Both join the same relative tail under their respective roots.
    expect(pushStorePath(agentDir)).toBe(join(agentDir, "dori", "push", "subscriptions.json"))
    expect(legacyPushStorePath(agentDir)).toBe(join(agentDir, "dori", "push", "subscriptions.json"))
    expect(pushSubscriptionId(ENDPOINT)).toMatch(/^[0-9a-f]{16}$/)
    expect(pushSubscriptionId(ENDPOINT)).toBe(pushSubscriptionId(ENDPOINT))
  })

  test("#given a valid subscription #when subscribed #then id plus created only, keys on disk at 0600, redacted list clean", () => {
    // given
    const store = createPushStore(agentDir, { now: () => nowMs })

    // when
    const result = store.subscribe({ endpoint: ENDPOINT, keys: sentinelKeys() })

    // then result carries no key material and no endpoint
    expect(result).toEqual({ id: pushSubscriptionId(ENDPOINT), created: true })
    expectNoSecrets(JSON.stringify(result))

    // then the store file exists at mode 0600 and holds the keys on disk only
    // Intentional change: the default store now writes under the derived
    // dataDir join(agentDir, "opencode-port"), not the legacy agentDir path.
    const path = pushStorePath(join(agentDir, "opencode-port"))
    expect(existsSync(path)).toBe(true)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const onDisk = JSON.parse(readFileSync(path, "utf8")) as Array<Record<string, unknown>>
    expect(onDisk).toEqual([
      {
        id: result.id,
        endpoint: ENDPOINT,
        keys: sentinelKeys(),
        createdAt: T0_ISO,
        lastSeenAt: T0_ISO,
      },
    ])

    // then the redacted list is id, host, createdAt only
    const redacted = store.listRedacted()
    expect(redacted).toEqual([{ id: result.id, host: "push.example.com", createdAt: T0_ISO }])
    expectNoSecrets(JSON.stringify(redacted))
  })

  test("#given an existing endpoint #when subscribed again with rotated keys #then stable id, created false, createdAt kept, lastSeenAt refreshed", () => {
    // given
    const store = createPushStore(agentDir, { now: () => nowMs })
    const first = store.subscribe({ endpoint: ENDPOINT, keys: sentinelKeys() })

    // when
    nowMs = T1
    const second = store.subscribe({
      endpoint: ENDPOINT,
      keys: { p256dh: ROTATED_P256DH, auth: ROTATED_AUTH },
    })

    // then
    expect(second).toEqual({ id: first.id, created: false })
    expectNoSecrets(JSON.stringify(second))
    expect(store.listRedacted()).toEqual([{ id: first.id, host: "push.example.com", createdAt: T0_ISO }])
    const loaded = loadPushSubscriptions(agentDir)
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.createdAt).toBe(T0_ISO)
    expect(loaded[0]?.lastSeenAt).toBe(T1_ISO)
    expect(loaded[0]?.keys).toEqual({ p256dh: ROTATED_P256DH, auth: ROTATED_AUTH })
    const onDisk = readFileSync(pushStorePath(join(agentDir, "opencode-port")), "utf8")
    expect(onDisk).toContain(ROTATED_P256DH)
    expect(onDisk).not.toContain(SENTINEL_P256DH)
  })

  test("#given a stored subscription #when unsubscribed by id #then true once, false after, unknown ids false", () => {
    // given
    const store = createPushStore(agentDir, { now: () => nowMs })
    const { id } = store.subscribe({ endpoint: ENDPOINT, keys: sentinelKeys() })

    // when / then
    expect(store.unsubscribe(id)).toBe(true)
    expect(store.listRedacted()).toEqual([])
    expect(store.unsubscribe(id)).toBe(false)
    expect(store.unsubscribe("no-such-id")).toBe(false)
    expect(store.unsubscribe("")).toBe(false)
    expect(loadPushSubscriptions(agentDir)).toEqual([])
  })

  test("#given the standalone helpers #when subscribe and unsubscribe via agent dir #then same store file", () => {
    // when
    const result = subscribePush(agentDir, { endpoint: OTHER_ENDPOINT, keys: sentinelKeys() }, { now: () => T0 })

    // then
    expect(result.created).toBe(true)
    expect(loadPushSubscriptions(agentDir)).toHaveLength(1)
    expect(unsubscribePush(agentDir, result.id)).toBe(true)
    expect(loadPushSubscriptions(agentDir)).toEqual([])
  })

  test("#given invalid subscribe inputs #when subscribed #then usage errors, no values echoed, nothing stored", () => {
    // given
    const store = createPushStore(agentDir, { now: () => nowMs })
    const longP256dh = "p".repeat(513)
    const longAuth = "a".repeat(513)
    const cases: Array<{ name: string; input: unknown; message: string }> = [
      { name: "non-object body", input: "nope", message: "endpoint and keys" },
      { name: "array body", input: [], message: "endpoint and keys" },
      { name: "missing endpoint", input: { keys: sentinelKeys() }, message: "endpoint must be a string" },
      {
        name: "non-https endpoint",
        input: { endpoint: "http://push.example.com/send/x", keys: sentinelKeys() },
        message: "endpoint must use https",
      },
      {
        name: "unparseable endpoint",
        input: { endpoint: "not a url", keys: sentinelKeys() },
        message: "endpoint must be a valid https URL",
      },
      {
        name: "endpoint without host",
        input: { endpoint: "https://", keys: sentinelKeys() },
        message: "endpoint must be a valid https URL",
      },
      {
        name: "endpoint with credentials",
        input: { endpoint: "https://user:pass@push.example.com/send/x", keys: sentinelKeys() },
        message: "endpoint must not embed credentials",
      },
      {
        name: "endpoint with whitespace",
        input: { endpoint: "https://push.example.com/send/a b", keys: sentinelKeys() },
        message: "endpoint must not contain whitespace",
      },
      { name: "missing keys", input: { endpoint: ENDPOINT }, message: "keys must be an object" },
      { name: "keys not an object", input: { endpoint: ENDPOINT, keys: "nope" }, message: "keys must be an object" },
      {
        name: "missing p256dh",
        input: { endpoint: ENDPOINT, keys: { auth: SENTINEL_AUTH } },
        message: "keys.p256dh must be a string",
      },
      {
        name: "empty p256dh",
        input: { endpoint: ENDPOINT, keys: { p256dh: "", auth: SENTINEL_AUTH } },
        message: "keys.p256dh must be a string of 16 to 512 characters",
      },
      {
        name: "too-short p256dh",
        input: { endpoint: ENDPOINT, keys: { p256dh: "short", auth: SENTINEL_AUTH } },
        message: "keys.p256dh must be a string of 16 to 512 characters",
      },
      {
        name: "too-long p256dh",
        input: { endpoint: ENDPOINT, keys: { p256dh: longP256dh, auth: SENTINEL_AUTH } },
        message: "keys.p256dh must be a string of 16 to 512 characters",
      },
      {
        name: "p256dh with whitespace",
        input: { endpoint: ENDPOINT, keys: { p256dh: `${SENTINEL_P256DH} tail`, auth: SENTINEL_AUTH } },
        message: "keys.p256dh must not contain whitespace",
      },
      {
        name: "missing auth",
        input: { endpoint: ENDPOINT, keys: { p256dh: SENTINEL_P256DH } },
        message: "keys.auth must be a string",
      },
      {
        name: "too-short auth",
        input: { endpoint: ENDPOINT, keys: { p256dh: SENTINEL_P256DH, auth: "tiny" } },
        message: "keys.auth must be a string of 8 to 512 characters",
      },
      {
        name: "too-long auth",
        input: { endpoint: ENDPOINT, keys: { p256dh: SENTINEL_P256DH, auth: longAuth } },
        message: "keys.auth must be a string of 8 to 512 characters",
      },
      {
        name: "non-string auth",
        input: { endpoint: ENDPOINT, keys: { p256dh: SENTINEL_P256DH, auth: 42 } },
        message: "keys.auth must be a string",
      },
    ]

    // when / then every case refuses with a field message and stores nothing
    for (const entry of cases) {
      const message = captureThrow(() => store.subscribe(entry.input as never))
      expect(`${entry.name}: ${message}`).toContain(entry.message)
      expectNoSecrets(message)
      expect(loadPushSubscriptions(agentDir)).toEqual([])
    }
    expect(existsSync(pushStorePath(join(agentDir, "opencode-port")))).toBe(false)
    expect(existsSync(legacyPushStorePath(agentDir))).toBe(false)
  })

  test("#given two subscriptions #when listRedacted runs #then hosts only, sentinel paths and keys absent", () => {
    // given
    const store = createPushStore(agentDir, { now: () => nowMs })
    const first = store.subscribe({ endpoint: ENDPOINT, keys: sentinelKeys() })
    const second = store.subscribe({ endpoint: OTHER_ENDPOINT, keys: sentinelKeys() })

    // when
    const redacted = store.listRedacted()

    // then
    expect(redacted).toEqual([
      { id: first.id, host: "push.example.com", createdAt: T0_ISO },
      { id: second.id, host: "push.example.org", createdAt: T0_ISO },
    ])
    expect(first.id).not.toBe(second.id)
    expectNoSecrets(JSON.stringify(redacted))
  })

  test("#given a corrupt store file holding a sentinel #when loaded #then unreadable error without the sentinel", () => {
    // given
    const path = legacyPushStorePath(agentDir)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(
      path,
      JSON.stringify([{ id: "x", endpoint: ENDPOINT, keys: sentinelKeys(), createdAt: T0_ISO }]),
      "utf8",
    )

    // when
    const message = captureThrow(() => loadPushSubscriptions(agentDir))

    // then
    expect(message).toBe("push subscription store unreadable")
    expectNoSecrets(message)
  })

  test("#given a missing store file #when loaded #then empty list and no file created", () => {
    expect(loadPushSubscriptions(agentDir)).toEqual([])
    expect(existsSync(pushStorePath(join(agentDir, "opencode-port")))).toBe(false)
    expect(existsSync(legacyPushStorePath(agentDir))).toBe(false)
  })
})

describe("push trigger decision", () => {
  const at = T0

  test("#given the needs-you status set #when inspected #then waiting and ready only", () => {
    expect(NEEDS_YOU_STATUSES).toEqual(["waiting", "ready"])
    expect(PUSH_DEDUPE_WINDOW_MS).toBe(15 * 60 * 1000)
    expect(isNeedsYouStatus("waiting")).toBe(true)
    expect(isNeedsYouStatus("ready")).toBe(true)
    expect(isNeedsYouStatus("working")).toBe(false)
  })

  test("#given a transition table #when shouldFire runs #then only non-needs-you into needs-you fires", () => {
    // Table: from needs-you never fires (already needs-you, including
    // waiting->ready and ready->waiting); into non-needs-you never fires.
    const cases: Array<{ from: string; to: string; fire: boolean }> = [
      { from: "working", to: "waiting", fire: true },
      { from: "working", to: "ready", fire: true },
      { from: "idle", to: "waiting", fire: true },
      { from: "paused", to: "ready", fire: true },
      { from: "done", to: "waiting", fire: true },
      { from: "waiting", to: "ready", fire: false },
      { from: "ready", to: "waiting", fire: false },
      { from: "waiting", to: "waiting", fire: false },
      { from: "ready", to: "ready", fire: false },
      { from: "working", to: "working", fire: false },
      { from: "working", to: "done", fire: false },
      { from: "working", to: "Waiting", fire: false },
    ]

    for (const entry of cases) {
      const transition: PushTransition = { laneKey: "lane-alpha", from: entry.from, to: entry.to, at }
      expect(shouldFire(transition)).toBe(entry.fire)
      expect(evaluatePushTrigger(transition).fire).toBe(entry.fire)
      if (!entry.fire) {
        expect(evaluatePushTrigger(transition).reason).toBe("not_needs_you_transition")
      }
    }
  })

  test("#given a last-fired record #when the same laneKey and to recur #then deduped inside 15 minutes, fires at the boundary", () => {
    const lastFired = { laneKey: "lane-alpha", to: "waiting", at }

    const inside: PushTransition = {
      laneKey: "lane-alpha",
      from: "working",
      to: "waiting",
      at: at + PUSH_DEDUPE_WINDOW_MS - 1,
    }
    expect(evaluatePushTrigger(inside, lastFired)).toEqual({ fire: false, reason: "deduped" })
    expect(shouldFire(inside, lastFired)).toBe(false)

    const boundary: PushTransition = {
      laneKey: "lane-alpha",
      from: "working",
      to: "waiting",
      at: at + PUSH_DEDUPE_WINDOW_MS,
    }
    expect(evaluatePushTrigger(boundary, lastFired)).toEqual({ fire: true, reason: "fire" })

    const outOfOrder: PushTransition = { laneKey: "lane-alpha", from: "working", to: "waiting", at: at - 1 }
    expect(evaluatePushTrigger(outOfOrder, lastFired).reason).toBe("deduped")
  })

  test("#given a last-fired record #when lane or target status differs #then the dedupe key differs and it fires", () => {
    const lastFired = { laneKey: "lane-alpha", to: "waiting", at }

    const otherLane: PushTransition = { laneKey: "lane-beta", from: "working", to: "waiting", at: at + 60_000 }
    expect(shouldFire(otherLane, lastFired)).toBe(true)

    const otherTo: PushTransition = { laneKey: "lane-alpha", from: "working", to: "ready", at: at + 60_000 }
    expect(shouldFire(otherTo, lastFired)).toBe(true)
  })

  test("#given invalid transitions #when evaluated #then invalid_transition and no fire", () => {
    const cases: PushTransition[] = [
      { laneKey: "", from: "working", to: "waiting", at },
      { laneKey: "lane-alpha", from: "", to: "waiting", at },
      { laneKey: "lane-alpha", from: "working", to: "", at },
      { laneKey: "lane-alpha", from: "working", to: "waiting", at: -1 },
      { laneKey: "lane-alpha", from: "working", to: "waiting", at: Number.NaN },
    ]
    for (const transition of cases) {
      expect(evaluatePushTrigger(transition)).toEqual({ fire: false, reason: "invalid_transition" })
      expect(shouldFire(transition)).toBe(false)
    }
  })

  test("#given a fired transition #when buildPushPayload runs #then exact title laneKey status at", () => {
    const payload = buildPushPayload({ laneKey: "lane-alpha", from: "working", to: "waiting", at })
    expect(payload).toEqual({
      title: "Lane waiting: lane-alpha",
      laneKey: "lane-alpha",
      status: "waiting",
      at,
    })
  })
})

describe("onNeedYou delivery", () => {
  let agentDir = ""
  let store: ReturnType<typeof createPushStore>
  let firstId = ""
  let secondId = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-push-deliver-"))
    store = createPushStore(agentDir, { now: () => T0 })
    firstId = store.subscribe({ endpoint: ENDPOINT, keys: sentinelKeys() }).id
    secondId = store.subscribe({ endpoint: OTHER_ENDPOINT, keys: sentinelKeys() }).id
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  const transition: PushTransition = { laneKey: "lane-alpha", from: "working", to: "waiting", at: T0 }

  test("#given a fake sender and two subscriptions #when onNeedYou fires #then one send per subscription with the built payload", async () => {
    // given
    const calls: Array<{ id: string; payload: PushPayload }> = []
    const sender: PushSenderPort = {
      send: async (subscription: PushSubscription, payload: PushPayload) => {
        calls.push({ id: subscription.id, payload })
      },
    }

    // when
    const result = await onNeedYou(transition, { store, sender, vapidConfigured: true })

    // then
    const expectedPayload: PushPayload = {
      title: "Lane waiting: lane-alpha",
      laneKey: "lane-alpha",
      status: "waiting",
      at: T0,
    }
    expect(calls).toEqual([
      { id: firstId, payload: expectedPayload },
      { id: secondId, payload: expectedPayload },
    ])
    expect(result).toEqual({
      fired: true,
      reason: "fire",
      queued: 0,
      delivered: [firstId, secondId],
      failures: [],
      payload: expectedPayload,
    })
    expectNoSecrets(JSON.stringify(result))
  })

  test("#given a fake sender #when the transition is waiting to ready #then no send and not_needs_you_transition", async () => {
    // given
    const calls: string[] = []
    const sender: PushSenderPort = {
      send: (subscription: PushSubscription) => {
        calls.push(subscription.id)
      },
    }

    // when
    const result = await onNeedYou(
      { laneKey: "lane-alpha", from: "waiting", to: "ready", at: T0 },
      { store, sender, vapidConfigured: true },
    )

    // then
    expect(result).toEqual({
      fired: false,
      reason: "not_needs_you_transition",
      queued: 0,
      delivered: [],
      failures: [],
      payload: null,
    })
    expect(calls).toEqual([])
  })

  test("#given a fake sender and a last-fired record #when the same transition recurs inside the window #then deduped and no second send", async () => {
    // given
    const calls: string[] = []
    const sender: PushSenderPort = {
      send: (subscription: PushSubscription) => {
        calls.push(subscription.id)
      },
    }
    const first = await onNeedYou(transition, { store, sender, vapidConfigured: true })
    expect(first.fired).toBe(true)
    expect(calls).toHaveLength(2)

    // when
    const second = await onNeedYou(
      { ...transition, at: T0 + 60_000 },
      {
        store,
        sender,
        vapidConfigured: true,
        lastFired: { laneKey: "lane-alpha", to: "waiting", at: T0 },
      },
    )

    // then
    expect(second.fired).toBe(false)
    expect(second.reason).toBe("deduped")
    expect(second.payload).toBeNull()
    expect(calls).toHaveLength(2)
  })

  test("#given a sender that throws for one subscription #when onNeedYou fires #then failure collected scrubbed, the other subscription still delivered", async () => {
    // given the throw embeds the subscription key to prove scrubbing
    const attempted: string[] = []
    const sender: PushSenderPort = {
      send: async (subscription: PushSubscription) => {
        attempted.push(subscription.id)
        if (subscription.id === firstId) {
          throw new Error(`push gateway rejected ${subscription.keys.p256dh} for ${subscription.endpoint}`)
        }
      },
    }

    // when
    const result = await onNeedYou(transition, { store, sender, vapidConfigured: true })

    // then
    expect(attempted).toEqual([firstId, secondId])
    expect(result.fired).toBe(true)
    expect(result.reason).toBe("fire")
    expect(result.delivered).toEqual([secondId])
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]?.id).toBe(firstId)
    expect(result.failures[0]?.error).toContain("push gateway rejected")
    expect(result.failures[0]?.error).toContain("[redacted]")
    expectNoSecrets(JSON.stringify(result))
  })

  test("#given a sender that throws for every subscription #when onNeedYou fires #then delivery_failed with both failures", async () => {
    // given
    const sender: PushSenderPort = {
      send: () => {
        throw new Error("gateway down")
      },
    }

    // when
    const result = await onNeedYou(transition, { store, sender, vapidConfigured: true })

    // then
    expect(result.fired).toBe(false)
    expect(result.reason).toBe("delivery_failed")
    expect(result.delivered).toEqual([])
    expect(result.failures.map((failure) => failure.id)).toEqual([firstId, secondId])
    expect(result.failures.map((failure) => failure.error)).toEqual(["gateway down", "gateway down"])
  })

  test("#given no sender #when onNeedYou would fire #then sender_not_configured with the honest queued count and the payload", async () => {
    // when
    const result = await onNeedYou(transition, { store, vapidConfigured: true })

    // then
    expect(result.fired).toBe(false)
    expect(result.reason).toBe("sender_not_configured")
    expect(result.queued).toBe(2)
    expect(result.delivered).toEqual([])
    expect(result.payload).toEqual({
      title: "Lane waiting: lane-alpha",
      laneKey: "lane-alpha",
      status: "waiting",
      at: T0,
    })
    expectNoSecrets(JSON.stringify(result))
  })

  test("#given a sender but VAPID not configured #when onNeedYou would fire #then vapid_not_configured, queued count, sender never called", async () => {
    // given
    const calls: string[] = []
    const sender: PushSenderPort = {
      send: (subscription: PushSubscription) => {
        calls.push(subscription.id)
      },
    }

    // when
    const result = await onNeedYou(transition, { store, sender, vapidConfigured: false })

    // then
    expect(result.fired).toBe(false)
    expect(result.reason).toBe("vapid_not_configured")
    expect(result.queued).toBe(2)
    expect(calls).toEqual([])
  })

  test("#given an empty store #when onNeedYou would fire #then no_subscriptions and the sender never called", async () => {
    // given
    const emptyAgentDir = mkdtempSync(join(tmpdir(), "omo-port-push-empty-"))
    try {
      const emptyStore = createPushStore(emptyAgentDir, { now: () => T0 })
      const calls: string[] = []
      const sender: PushSenderPort = {
        send: (subscription: PushSubscription) => {
          calls.push(subscription.id)
        },
      }

      // when
      const result = await onNeedYou(transition, { store: emptyStore, sender, vapidConfigured: true })

      // then
      expect(result.fired).toBe(false)
      expect(result.reason).toBe("no_subscriptions")
      expect(result.queued).toBe(0)
      expect(result.payload?.laneKey).toBe("lane-alpha")
      expect(calls).toEqual([])
    } finally {
      rmSync(emptyAgentDir, { recursive: true, force: true })
    }
  })
})

describe("push daemon route", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-push-route-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  // Intentional change: route deps now pin the dataDir explicitly so the
  // handler never derives a real-home path during tests.
  const routeDeps = () => ({ now: () => T0, dataDir: join(agentDir, "opencode-port") })
  const validBody = { endpoint: ENDPOINT, keys: sentinelKeys() }

  test("#given a valid subscribe body #when POST runs twice #then 201 then 200 with the same id and no secrets in either body", () => {
    // when
    const created = handlePushRoute("/push/subscribe", "POST", agentDir, validBody, routeDeps())
    const existing = handlePushRoute("/push/subscribe", "POST", agentDir, validBody, routeDeps())

    // then
    expect(created?.status).toBe(201)
    expect(existing?.status).toBe(200)
    expect(created?.body).toEqual({ id: pushSubscriptionId(ENDPOINT) })
    expect(existing?.body).toEqual(created?.body)
    expectNoSecrets(JSON.stringify(created?.body))
    expectNoSecrets(JSON.stringify(existing?.body))
    expect(statSync(pushStorePath(join(agentDir, "opencode-port"))).mode & 0o777).toBe(0o600)
  })

  test("#given a stored subscription #when GET subscriptions and DELETE subscribe run #then redacted count and removed boolean track each step", () => {
    // given
    const created = handlePushRoute("/push/subscribe", "POST", agentDir, validBody, routeDeps())
    const id = (created?.body as { id: string }).id

    // when / then GET lists the redacted row only
    const listed = handlePushRoute("/push/subscriptions", "GET", agentDir, undefined, routeDeps())
    expect(listed).toEqual({
      status: 200,
      body: { count: 1, subscriptions: [{ id, host: "push.example.com", createdAt: T0_ISO }] },
    })
    expectNoSecrets(JSON.stringify(listed?.body))

    // when / then DELETE removes once, then reports false
    expect(handlePushRoute("/push/subscribe", "DELETE", agentDir, { id }, routeDeps())).toEqual({
      status: 200,
      body: { removed: true },
    })
    expect(handlePushRoute("/push/subscribe", "DELETE", agentDir, { id }, routeDeps())).toEqual({
      status: 200,
      body: { removed: false },
    })
    expect(handlePushRoute("/push/subscriptions", "GET", agentDir, undefined, routeDeps())).toEqual({
      status: 200,
      body: { count: 0, subscriptions: [] },
    })
  })

  test("#given invalid POST bodies #when the route runs #then 400 field errors with no key echo and nothing stored", () => {
    const cases: Array<{ name: string; body: unknown }> = [
      { name: "missing body", body: undefined },
      { name: "array body", body: [] },
      { name: "string body", body: "nope" },
      { name: "non-https endpoint with sentinel keys", body: { endpoint: "http://push.example.com/send/x", keys: sentinelKeys() } },
      { name: "missing endpoint with sentinel keys", body: { keys: sentinelKeys() } },
      { name: "missing keys", body: { endpoint: ENDPOINT } },
      { name: "missing auth", body: { endpoint: ENDPOINT, keys: { p256dh: SENTINEL_P256DH } } },
      { name: "too-short p256dh", body: { endpoint: ENDPOINT, keys: { p256dh: "short", auth: SENTINEL_AUTH } } },
    ]

    for (const entry of cases) {
      const routed = handlePushRoute("/push/subscribe", "POST", agentDir, entry.body, routeDeps())
      expect(routed?.status).toBe(400)
      expect(typeof (routed?.body as { error: unknown }).error).toBe("string")
      expectNoSecrets(JSON.stringify(routed?.body))
      expect(loadPushSubscriptions(agentDir)).toEqual([])
    }
  })

  test("#given invalid DELETE bodies #when the route runs #then 400, and an unknown id is 200 removed false", () => {
    const invalidBodies: unknown[] = [undefined, [], {}, { id: "" }, { id: "   " }, { id: 42 }]
    for (const body of invalidBodies) {
      const routed = handlePushRoute("/push/subscribe", "DELETE", agentDir, body, routeDeps())
      expect(routed?.status).toBe(400)
      expect(typeof (routed?.body as { error: unknown }).error).toBe("string")
    }
    expect(handlePushRoute("/push/subscribe", "DELETE", agentDir, { id: "no-such-id" }, routeDeps())).toEqual({
      status: 200,
      body: { removed: false },
    })
  })

  test("#given known paths with wrong methods and unknown paths #when the route runs #then 405 shapes and undefined fallthrough", () => {
    expect(handlePushRoute("/push/subscribe", "GET", agentDir, undefined, routeDeps())).toEqual({
      status: 405,
      body: { error: "method not allowed" },
    })
    expect(handlePushRoute("/push/subscribe", "PUT", agentDir, validBody, routeDeps())?.status).toBe(405)
    expect(handlePushRoute("/push/subscriptions", "POST", agentDir, validBody, routeDeps())?.status).toBe(405)
    expect(handlePushRoute("/push/subscriptions", "DELETE", agentDir, { id: "x" }, routeDeps())?.status).toBe(405)
    expect(handlePushRoute("/nope", "GET", agentDir, undefined, routeDeps())).toBeUndefined()
    expect(handlePushRoute("/dori/status", "POST", agentDir, {}, routeDeps())).toBeUndefined()
    expect(handlePushRoute("/push/subscribee", "POST", agentDir, validBody, routeDeps())).toBeUndefined()
  })

  test("#given trailing slash, query string, and lowercase method #when GET subscriptions runs #then normalized and served", () => {
    handlePushRoute("/push/subscribe", "POST", agentDir, validBody, routeDeps())
    expect(handlePushRoute("/push/subscriptions/", "GET", agentDir, undefined, routeDeps())?.status).toBe(200)
    expect(handlePushRoute("/push/subscriptions?verbose=1", "GET", agentDir, undefined, routeDeps())?.status).toBe(200)
    expect(handlePushRoute("/push/subscriptions", "get", agentDir, undefined, routeDeps())?.status).toBe(200)
  })
})

describe("push dual-read store", () => {
  let agentDir = ""
  let dataDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-push-dual-"))
    dataDir = join(agentDir, "opencode-port")
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  function seedStoreFile(path: string, endpoint: string, keys: { p256dh: string; auth: string }): string {
    mkdirSync(dirname(path), { recursive: true })
    const text = `${JSON.stringify([{ id: pushSubscriptionId(endpoint), endpoint, keys, createdAt: T0_ISO, lastSeenAt: T0_ISO }])}\n`
    writeFileSync(path, text, "utf8")
    return text
  }

  test("#given a legacy-only store file #when listRedacted runs #then the legacy row is read", () => {
    // given
    seedStoreFile(legacyPushStorePath(agentDir), ENDPOINT, sentinelKeys())
    const store = createPushStore(agentDir, { now: () => T0, dataDir })

    // when
    const redacted = store.listRedacted()

    // then
    expect(redacted).toEqual([{ id: pushSubscriptionId(ENDPOINT), host: "push.example.com", createdAt: T0_ISO }])
    expectNoSecrets(JSON.stringify(redacted))
    expect(store.dataDir).toBe(dataDir)
    expect(store.path).toBe(pushStorePath(dataDir))
  })

  test("#given a legacy-only store file #when subscribing a new endpoint #then the new file holds both rows and legacy is unchanged", () => {
    // given
    const legacyText = seedStoreFile(legacyPushStorePath(agentDir), ENDPOINT, sentinelKeys())
    const store = createPushStore(agentDir, { now: () => T0, dataDir })

    // when
    const result = store.subscribe({ endpoint: OTHER_ENDPOINT, keys: sentinelKeys() })

    // then
    expect(result.created).toBe(true)
    expect(readFileSync(legacyPushStorePath(agentDir), "utf8")).toBe(legacyText)
    const onDisk = JSON.parse(readFileSync(pushStorePath(dataDir), "utf8")) as Array<{ endpoint: string }>
    expect(onDisk.map((row) => row.endpoint)).toEqual([ENDPOINT, OTHER_ENDPOINT])
    expect(store.listRedacted()).toHaveLength(2)
  })

  test("#given new and legacy store files #when listing #then the new file wins", () => {
    // given
    seedStoreFile(legacyPushStorePath(agentDir), ENDPOINT, sentinelKeys())
    seedStoreFile(pushStorePath(dataDir), OTHER_ENDPOINT, sentinelKeys())
    const store = createPushStore(agentDir, { now: () => T0, dataDir })

    // when / then
    expect(store.listRedacted()).toEqual([{ id: pushSubscriptionId(OTHER_ENDPOINT), host: "push.example.org", createdAt: T0_ISO }])
  })

  test("#given a legacy-only store file #when the route lists and subscribes with deps.dataDir #then reads fall back and writes go to the new path only", () => {
    // given
    const legacyText = seedStoreFile(legacyPushStorePath(agentDir), ENDPOINT, sentinelKeys())

    // when
    const listed = handlePushRoute("/push/subscriptions", "GET", agentDir, undefined, { now: () => T0, dataDir })

    // then
    expect(listed).toEqual({
      status: 200,
      body: { count: 1, subscriptions: [{ id: pushSubscriptionId(ENDPOINT), host: "push.example.com", createdAt: T0_ISO }] },
    })

    // when
    const created = handlePushRoute(
      "/push/subscribe",
      "POST",
      agentDir,
      { endpoint: OTHER_ENDPOINT, keys: sentinelKeys() },
      { now: () => T0, dataDir },
    )

    // then
    expect(created?.status).toBe(201)
    expect(readFileSync(legacyPushStorePath(agentDir), "utf8")).toBe(legacyText)
    const listedAfter = handlePushRoute("/push/subscriptions", "GET", agentDir, undefined, { now: () => T0, dataDir })
    expect((listedAfter?.body as { count: number }).count).toBe(2)
  })

  test("#given route env with an XDG data home and no trio #when subscribing without deps.dataDir #then the new XDG data path is written", () => {
    // given
    const sandbox = mkdtempSync(join(tmpdir(), "omo-port-push-route-env-"))
    try {
      const xdgDataHome = join(sandbox, "xdg-data")
      const env = { HOME: join(sandbox, "home"), XDG_DATA_HOME: xdgDataHome }

      // when
      const created = handlePushRoute(
        "/push/subscribe",
        "POST",
        agentDir,
        { endpoint: ENDPOINT, keys: sentinelKeys() },
        { now: () => T0, env },
      )

      // then
      const expectedDataDir = join(xdgDataHome, "opencode", "omo-port")
      expect(created?.status).toBe(201)
      expect(existsSync(pushStorePath(expectedDataDir))).toBe(true)
      expect(existsSync(legacyPushStorePath(agentDir))).toBe(false)
      const listed = handlePushRoute("/push/subscriptions", "GET", agentDir, undefined, { now: () => T0, env })
      expect((listed?.body as { count: number }).count).toBe(1)
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
