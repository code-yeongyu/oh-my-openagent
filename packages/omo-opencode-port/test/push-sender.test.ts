// given / when / then
// WHATS-NOT-DONE gap 3: real RFC 8291 encryption + VAPID sender, gone
// unsubscribe, persisted dedupe, needs-you observation, daemon routes.
// Decryption in this file is an independent RFC 8291 implementation (not
// the sender's helpers), so a roundtrip proves wire compatibility.

import { afterEach, describe, expect, test } from "bun:test"
import {
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  verify,
  type KeyObject,
} from "node:crypto"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createPushDelivery,
  createWebPushSender,
  handlePushNotifyRoute,
  loadVapidPrivateKey,
  pushLastFiredPath,
  resolveVapidConfig,
  PushGoneError,
} from "../src/daemon/push-sender.ts"
import { createPushStore, type PushSubscription } from "../src/daemon/push.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function b64u(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url")
}

interface ReceiverKeys {
  privateKey: KeyObject
  publicBytes: Buffer
  subscription: PushSubscription
}

function makeReceiver(endpoint: string): ReceiverKeys {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const jwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string }
  const publicBytes = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ])
  return {
    privateKey: pair.privateKey,
    publicBytes,
    subscription: {
      id: "test-sub-1",
      endpoint,
      keys: { p256dh: b64u(publicBytes), auth: b64u(randomBytes(16)) },
      createdAt: new Date(0).toISOString(),
    },
  }
}

function publicKeyFromPoint(point: Buffer): KeyObject {
  return createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64u(point.subarray(1, 33)),
      y: b64u(point.subarray(33, 65)),
    },
    format: "jwk",
  })
}

function decryptPushBody(body: Uint8Array, receiver: ReceiverKeys): string {
  const bytes = Buffer.from(body)
  const salt = bytes.subarray(0, 16)
  const keyIdLength = bytes[20] as number
  const senderPublic = bytes.subarray(21, 21 + keyIdLength)
  const ciphertext = bytes.subarray(21 + keyIdLength)
  const sharedSecret = diffieHellman({
    privateKey: receiver.privateKey,
    publicKey: publicKeyFromPoint(senderPublic),
  })
  const authSecret = Buffer.from(receiver.subscription.keys.auth, "base64url")
  const info = Buffer.concat([Buffer.from("WebPushInfo\0", "utf8"), receiver.publicBytes, senderPublic])
  const ikm = Buffer.from(hkdfSync("sha256", sharedSecret, authSecret, info, 32))
  const contentKey = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16))
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12))
  const decipher = createDecipheriv("aes-128-gcm", contentKey, nonce)
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16))
  const plaintext = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ])
  // aes128gcm framing: data || 0x02 || zero padding.
  let end = plaintext.length - 1
  while (end > 0 && plaintext[end] === 0) end -= 1
  expect(plaintext[end]).toBe(2)
  return plaintext.subarray(0, end).toString("utf8")
}

function makeVapidEnv(): { env: NodeJS.ProcessEnv; publicKey: KeyObject } {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const privateJwk = pair.privateKey.export({ format: "jwk" }) as { d: string }
  const publicJwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string }
  const publicBytes = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(publicJwk.x, "base64url"),
    Buffer.from(publicJwk.y, "base64url"),
  ])
  return {
    env: {
      OMO_PUSH_VAPID_PRIVATE_KEY: privateJwk.d,
      OMO_PUSH_VAPID_PUBLIC_KEY: b64u(publicBytes),
      OMO_PUSH_VAPID_SUBJECT: "mailto:ops@example.com",
    },
    publicKey: pair.publicKey,
  }
}

describe("resolveVapidConfig", () => {
  test("#given no env #when resolved #then not configured and the private env name is missing", () => {
    const resolved = resolveVapidConfig({})
    expect(resolved.configured).toBe(false)
    expect(resolved.missing).toContain("OMO_PUSH_VAPID_PRIVATE_KEY")
  })

  test("#given only a private key #when resolved #then configured with the public point derived", () => {
    const { env } = makeVapidEnv()
    const resolved = resolveVapidConfig({ OMO_PUSH_VAPID_PRIVATE_KEY: env["OMO_PUSH_VAPID_PRIVATE_KEY"] })
    expect(resolved.configured).toBe(true)
    expect(resolved.publicKeyBase64url).toBe(env["OMO_PUSH_VAPID_PUBLIC_KEY"])
  })

  test("#given a garbage private key #when resolved #then not configured", () => {
    const resolved = resolveVapidConfig({ OMO_PUSH_VAPID_PRIVATE_KEY: "not-a-key" })
    expect(resolved.configured).toBe(false)
    expect(loadVapidPrivateKey("not-a-key")).toBeUndefined()
  })
})

describe("createWebPushSender wire format", () => {
  test("#given a receiver subscription #when send runs #then the body decrypts independently and the VAPID JWT verifies", async () => {
    // given
    const receiver = makeReceiver("https://push.example.com/send/abc123")
    const { env, publicKey } = makeVapidEnv()
    const captured: Array<{ url: string; init?: RequestInit }> = []
    const sender = createWebPushSender({
      env,
      now: () => 1_700_000_000_000,
      fetchFn: (async (url: unknown, init?: RequestInit) => {
        captured.push({ url: String(url), init })
        return new Response(null, { status: 201 })
      }) as unknown as typeof fetch,
    })
    const payload = { title: "Lane ready: l1", laneKey: "l1", status: "ready", at: 1_700_000_000_000 }

    // when
    await sender.send(receiver.subscription, payload)

    // then
    expect(sender.vapidConfigured).toBe(true)
    expect(captured).toHaveLength(1)
    expect(captured[0]?.url).toBe("https://push.example.com/send/abc123")
    const headers = captured[0]?.init?.headers as Record<string, string>
    expect(headers["Content-Encoding"]).toBe("aes128gcm")
    expect(headers["Authorization"]).toMatch(/^vapid t=/)
    const jwt = (headers["Authorization"] ?? "").replace("vapid t=", "").split(",")[0] ?? ""
    const [headerPart, claimsPart, signaturePart] = jwt.split(".")
    const claims = JSON.parse(Buffer.from(claimsPart ?? "", "base64url").toString("utf8")) as Record<string, unknown>
    expect(claims["aud"]).toBe("https://push.example.com")
    expect(claims["sub"]).toBe("mailto:ops@example.com")
    expect((claims["exp"] as number) - 1_700_000_000).toBeLessThanOrEqual(86_400)
    expect(
      verify(
        "sha256",
        Buffer.from(`${headerPart}.${claimsPart}`, "utf8"),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signaturePart ?? "", "base64url"),
      ),
    ).toBe(true)
    const body = captured[0]?.init?.body as Uint8Array
    expect(decryptPushBody(body, receiver)).toBe(JSON.stringify(payload))
  })

  test("#given a 410 push service #when send runs #then PushGoneError names the subscription", async () => {
    // given
    const receiver = makeReceiver("https://push.example.com/gone")
    const { env } = makeVapidEnv()
    const sender = createWebPushSender({
      env,
      fetchFn: (async () => new Response(null, { status: 410 })) as unknown as typeof fetch,
    })

    // when / then
    let error: unknown = null
    try {
      await sender.send(receiver.subscription, { title: "t", laneKey: "l", status: "ready", at: 1 })
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(PushGoneError)
    expect((error as PushGoneError).subscriptionId).toBe(receiver.subscription.id)
  })
})

describe("createPushDelivery", () => {
  test("#given a gone endpoint in the store #when firePush runs #then the subscription is removed and the failure recorded", async () => {
    // given
    const agentDir = makeTempDir("push-delivery-agent-")
    const store = createPushStore(agentDir)
    const receiver = makeReceiver("https://push.example.com/gone")
    store.subscribe({ endpoint: receiver.subscription.endpoint, keys: receiver.subscription.keys })
    const { env } = makeVapidEnv()
    const sender = createWebPushSender({
      env,
      fetchFn: (async () => new Response(null, { status: 410 })) as unknown as typeof fetch,
    })
    const delivery = createPushDelivery({ store, sender, vapidConfigured: true })
    const subId = store.listSubscriptions()[0]?.id ?? ""

    // when
    const result = await delivery.firePush({ laneKey: "l1", from: "working", to: "ready", at: 1_700_000_000_000 })

    // then
    expect(result.fired).toBe(false)
    expect(result.reason).toBe("delivery_failed")
    expect(result.failures).toEqual([{ id: subId, error: expect.stringContaining("410") }])
    expect(store.listSubscriptions()).toEqual([])
  })

  test("#given lane transitions #when observed #then only entries into needs-you fire, exactly once per transition", async () => {
    // given
    const agentDir = makeTempDir("push-observe-agent-")
    const store = createPushStore(agentDir)
    const receiver = makeReceiver("https://push.example.com/ok")
    store.subscribe({ endpoint: receiver.subscription.endpoint, keys: receiver.subscription.keys })
    const sent: string[] = []
    const delivery = createPushDelivery({
      store,
      vapidConfigured: true,
      sender: {
        send: async (subscription) => {
          sent.push(subscription.id)
        },
      },
    })

    // when
    const first = await delivery.observeTransitions([{ key: "l1", status: "working" }], 1_700_000_000_000)
    const second = await delivery.observeTransitions([{ key: "l1", status: "ready" }], 1_700_000_060_000)
    const third = await delivery.observeTransitions([{ key: "l1", status: "ready" }], 1_700_000_120_000)
    const backAndForth = await delivery.firePush({
      laneKey: "l1",
      from: "working",
      to: "ready",
      at: 1_700_000_180_000,
    })

    // then
    expect(first).toEqual([])
    expect(second).toHaveLength(1)
    expect(second[0]?.fired).toBe(true)
    expect(third).toEqual([])
    expect(backAndForth.reason).toBe("deduped")
    expect(sent).toHaveLength(1)
  })

  test("#given a persisted last-fired path #when a new delivery reads it #then dedupe survives the restart", async () => {
    // given
    const agentDir = makeTempDir("push-persist-agent-")
    const dataDir = makeTempDir("push-persist-data-")
    const store = createPushStore(agentDir, { dataDir })
    const receiver = makeReceiver("https://push.example.com/ok")
    store.subscribe({ endpoint: receiver.subscription.endpoint, keys: receiver.subscription.keys })
    const sender = { send: async () => {} }
    const first = createPushDelivery({
      store,
      sender,
      vapidConfigured: true,
      lastFiredPath: pushLastFiredPath(dataDir),
    })
    await first.firePush({ laneKey: "l1", from: "working", to: "ready", at: 1_700_000_000_000 })
    expect(existsSync(pushLastFiredPath(dataDir))).toBe(true)

    // when
    const restarted = createPushDelivery({
      store,
      sender,
      vapidConfigured: true,
      lastFiredPath: pushLastFiredPath(dataDir),
    })
    const result = await restarted.firePush({ laneKey: "l1", from: "working", to: "ready", at: 1_700_000_060_000 })

    // then
    expect(result.reason).toBe("deduped")
  })
})

describe("handlePushNotifyRoute", () => {
  test("#given no delivery wired #when notify posts #then 503 sender_not_configured; status still answers", async () => {
    // given
    const agentDir = makeTempDir("push-route-agent-")

    // when
    const notify = await handlePushNotifyRoute("/push/notify", "POST", {
      delivery: null,
      agentDir,
      body: { laneKey: "l1", from: "working", to: "ready" },
    })
    const status = await handlePushNotifyRoute("/push/status", "GET", { delivery: null, agentDir, env: {} })

    // then
    expect(notify?.status).toBe(503)
    expect(notify?.body).toMatchObject({ reason: "sender_not_configured" })
    expect(status?.status).toBe(200)
    expect(status?.body).toMatchObject({ vapidConfigured: false, subscriptions: 0 })
  })

  test("#given a wired delivery #when notify posts a needs-you transition #then it fires and returns the result", async () => {
    // given
    const agentDir = makeTempDir("push-route2-agent-")
    const store = createPushStore(agentDir)
    const receiver = makeReceiver("https://push.example.com/ok")
    store.subscribe({ endpoint: receiver.subscription.endpoint, keys: receiver.subscription.keys })
    const delivery = createPushDelivery({
      store,
      vapidConfigured: true,
      sender: { send: async () => {} },
    })

    // when
    const routed = await handlePushNotifyRoute("/push/notify", "POST", {
      delivery,
      agentDir,
      body: { laneKey: "l1", from: "working", to: "waiting", at: 1_700_000_000_000 },
    })

    // then
    expect(routed?.status).toBe(200)
    expect(routed?.body).toMatchObject({ fired: true, reason: "fire" })
  })
})
