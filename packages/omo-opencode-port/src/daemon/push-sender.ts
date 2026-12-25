// Web Push delivery backend (WHATS-NOT-DONE gap 3): RFC 8291 aes128gcm
// encryption plus VAPID (RFC 8292) signed POSTs to subscription endpoints,
// wired into the companion daemon behind the PushSenderPort contract in
// push.ts. VAPID material comes from env refs only: the env var NAMES are
// configurable (default OMO_PUSH_VAPID_PUBLIC_KEY /
// OMO_PUSH_VAPID_PRIVATE_KEY / OMO_PUSH_VAPID_SUBJECT), values are read at
// sender creation, and no key value ever reaches a result, error, or log
// line. A 404/410 from a push service throws PushGoneError so the delivery
// wrapper unsubscribes the dead record instead of retrying it forever.

import {
  createCipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto"
import { join } from "node:path"
import { atomicWriteJson, readJsonSafe } from "../kernel/dori-helpers.ts"
import {
  createPushStore,
  isNeedsYouStatus,
  onNeedYou,
  type OnNeedYouResult,
  type PushLastFired,
  type PushPayload,
  type PushSenderPort,
  type PushStore,
  type PushSubscription,
  type PushTransition,
} from "./push.ts"

export const PUSH_VAPID_PUBLIC_KEY_ENV = "OMO_PUSH_VAPID_PUBLIC_KEY"
export const PUSH_VAPID_PRIVATE_KEY_ENV = "OMO_PUSH_VAPID_PRIVATE_KEY"
export const PUSH_VAPID_SUBJECT_ENV = "OMO_PUSH_VAPID_SUBJECT"

export const PUSH_RECORD_SIZE = 4096
const VAPID_TOKEN_TTL_SECONDS = 12 * 60 * 60
const MAX_DATE_MS = 8_640_000_000_000_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function base64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url")
}

function base64urlDecode(text: string): Buffer {
  return Buffer.from(text, "base64url")
}

function oneLine(text: string): string {
  const out = text.replace(/\s+/g, " ").trim().slice(0, 200)
  return out === "" ? "internal error" : out
}

// ---------------------------------------------------------------------------
// VAPID configuration (env refs only)
// ---------------------------------------------------------------------------

export interface VapidEnvNames {
  publicKeyEnv?: string
  privateKeyEnv?: string
  subjectEnv?: string
}

export interface ResolvedVapidConfig {
  configured: boolean
  /** Base64url uncompressed P-256 public point, when known. */
  publicKeyBase64url?: string
  /** Private key value from the env ref. Internal only: never serialize. */
  privateKeyValue?: string
  subject: string
  /** Env names (not values) that were missing or invalid. */
  missing: string[]
}

function envName(value: string | undefined, fallback: string): string {
  const trimmed = nonEmptyString(value)
  return trimmed !== undefined && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(trimmed) ? trimmed : fallback
}

/**
 * Loads a P-256 private key from a PEM string or a base64url raw 32-byte
 * scalar (the form most VAPID generators print). Returns undefined for
 * anything else instead of throwing.
 */
export function loadVapidPrivateKey(value: string): KeyObject | undefined {
  try {
    if (value.includes("BEGIN")) {
      const key = createPrivateKey(value)
      return key.asymmetricKeyType === "ec" ? key : undefined
    }
    const raw = base64urlDecode(value.trim())
    if (raw.length !== 32) return undefined
    // Minimal PKCS8 wrapper (no [1] public key) around the raw scalar:
    // SEQ{ INT 0, SEQ{ OID ecPublicKey, OID prime256v1 },
    //       OCTET{ SEQ{ INT 1, OCTET raw32 } } } = 67 bytes total.
    const prefix = Buffer.from(
      "3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420",
      "hex",
    )
    const der = Buffer.concat([prefix, raw])
    const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" })
    return key.asymmetricKeyType === "ec" ? key : undefined
  } catch {
    return undefined
  }
}

function publicPointFromPrivateKey(privateKey: KeyObject): Buffer | undefined {
  try {
    const publicKey = createPublicKey(privateKey)
    const jwk = publicKey.export({ format: "jwk" }) as { x?: string; y?: string }
    if (typeof jwk.x !== "string" || typeof jwk.y !== "string") return undefined
    return Buffer.concat([Buffer.from([0x04]), base64urlDecode(jwk.x), base64urlDecode(jwk.y)])
  } catch {
    return undefined
  }
}

function isValidPublicPoint(value: string): boolean {
  try {
    const raw = base64urlDecode(value.trim())
    return raw.length === 65 && raw[0] === 0x04
  } catch {
    return false
  }
}

/**
 * Resolves VAPID config from env var values named by the configured env
 * names. Configured means: a usable private key is present, and the public
 * key is either configured as a valid uncompressed point or derivable from
 * that private key. `missing` names env vars that were absent/invalid;
 * values never appear in it.
 */
export function resolveVapidConfig(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  names: VapidEnvNames = {},
): ResolvedVapidConfig {
  const publicKeyEnv = envName(names.publicKeyEnv, PUSH_VAPID_PUBLIC_KEY_ENV)
  const privateKeyEnv = envName(names.privateKeyEnv, PUSH_VAPID_PRIVATE_KEY_ENV)
  const subjectEnv = envName(names.subjectEnv, PUSH_VAPID_SUBJECT_ENV)
  const missing: string[] = []
  const privateValue = nonEmptyString(env[privateKeyEnv])
  const privateKey = privateValue !== undefined ? loadVapidPrivateKey(privateValue) : undefined
  if (privateKey === undefined) missing.push(privateKeyEnv)
  let publicKeyBase64url = nonEmptyString(env[publicKeyEnv])
  if (publicKeyBase64url !== undefined && !isValidPublicPoint(publicKeyBase64url)) {
    publicKeyBase64url = undefined
  }
  if (publicKeyBase64url === undefined && privateKey !== undefined) {
    const point = publicPointFromPrivateKey(privateKey)
    publicKeyBase64url = point !== undefined ? base64urlEncode(point) : undefined
  }
  if (publicKeyBase64url === undefined && !missing.includes(publicKeyEnv)) missing.push(publicKeyEnv)
  const subjectRaw = nonEmptyString(env[subjectEnv])
  const subject =
    subjectRaw !== undefined && (subjectRaw.startsWith("mailto:") || subjectRaw.startsWith("https:"))
      ? subjectRaw
      : "mailto:omo-port@localhost"
  return {
    configured: privateKey !== undefined && publicKeyBase64url !== undefined,
    ...(publicKeyBase64url !== undefined ? { publicKeyBase64url } : {}),
    ...(privateValue !== undefined && privateKey !== undefined ? { privateKeyValue: privateValue } : {}),
    subject,
    missing,
  }
}

// ---------------------------------------------------------------------------
// RFC 8291 aes128gcm encryption
// ---------------------------------------------------------------------------

function publicPointBytes(uncompressed: Buffer): { x: string; y: string } {
  return {
    x: base64urlEncode(uncompressed.subarray(1, 33)),
    y: base64urlEncode(uncompressed.subarray(33, 65)),
  }
}

/**
 * Encrypts one payload for one subscription per RFC 8291: ephemeral
 * ECDH against the subscription p256dh key, HKDF-SHA256 key schedule with
 * the WebPushInfo context, aes128gcm content encoding
 * (salt || record-size || keyid-length || sender public || ciphertext).
 */
export function encryptPushPayload(
  plaintext: string,
  subscription: Pick<PushSubscription, "endpoint" | "keys">,
  recordSize: number = PUSH_RECORD_SIZE,
): Uint8Array {
  const uaPublic = base64urlDecode(subscription.keys.p256dh)
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("web push encryption failed: subscription p256dh is not an uncompressed P-256 point")
  }
  const salt = randomBytes(16)
  const ephemeral = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const asJwk = ephemeral.publicKey.export({ format: "jwk" }) as { x?: string; y?: string }
  if (typeof asJwk.x !== "string" || typeof asJwk.y !== "string") {
    throw new Error("web push encryption failed: sender ephemeral key export unreadable")
  }
  const asPublic = Buffer.concat([Buffer.from([0x04]), base64urlDecode(asJwk.x), base64urlDecode(asJwk.y)])
  const uaKey = createPublicKey({
    key: { kty: "EC", crv: "P-256", ...publicPointBytes(uaPublic) },
    format: "jwk",
  })
  const sharedSecret = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: uaKey })
  const info = Buffer.concat([Buffer.from("WebPushInfo\0", "utf8"), uaPublic, asPublic])
  // RFC 8291 §3.3: the IKM HKDF salt is the subscription auth secret; the
  // random salt only enters the aes128gcm content-encoding stage below.
  const authSecret = base64urlDecode(subscription.keys.auth)
  const ikm = Buffer.from(hkdfSync("sha256", sharedSecret, authSecret, info, 32))
  const contentKey = Buffer.from(
    hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16),
  )
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12))
  const record = Buffer.concat([Buffer.from(plaintext, "utf8"), Buffer.from([0x02])])
  const cipher = createCipheriv("aes-128-gcm", contentKey, nonce)
  const encrypted = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()])
  const header = Buffer.alloc(16 + 4 + 1 + 65)
  salt.copy(header, 0)
  header.writeUInt32BE(recordSize, 16)
  header[20] = 65
  asPublic.copy(header, 21)
  return Buffer.concat([header, encrypted])
}

// ---------------------------------------------------------------------------
// VAPID JWT + sender port
// ---------------------------------------------------------------------------

export function signVapidJwt(input: {
  audienceOrigin: string
  subject: string
  privateKey: KeyObject
  expiresAtSeconds: number
}): string {
  const header = base64urlEncode(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8"))
  const claims = base64urlEncode(
    Buffer.from(
      JSON.stringify({ aud: input.audienceOrigin, exp: input.expiresAtSeconds, sub: input.subject }),
      "utf8",
    ),
  )
  const signingInput = `${header}.${claims}`
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: input.privateKey,
    dsaEncoding: "ieee-p1363",
  })
  return `${signingInput}.${base64urlEncode(signature)}`
}

export class PushGoneError extends Error {
  override readonly name = "PushGoneError"
  readonly subscriptionId: string
  constructor(subscriptionId: string, message: string) {
    super(message)
    this.subscriptionId = subscriptionId
  }
}

export interface WebPushSenderDeps {
  env?: NodeJS.ProcessEnv
  vapidEnvNames?: VapidEnvNames
  fetchFn?: typeof fetch
  now?: () => number
}

export interface WebPushSender extends PushSenderPort {
  vapidConfigured: boolean
}

export function createWebPushSender(deps: WebPushSenderDeps = {}): WebPushSender {
  const env = deps.env ?? process.env
  const fetchFn = deps.fetchFn ?? fetch
  const nowFn = deps.now ?? Date.now
  const vapid = resolveVapidConfig(env, deps.vapidEnvNames ?? {})
  const privateKey =
    vapid.privateKeyValue !== undefined ? loadVapidPrivateKey(vapid.privateKeyValue) : undefined
  return {
    vapidConfigured: vapid.configured && privateKey !== undefined && vapid.publicKeyBase64url !== undefined,
    async send(subscription: PushSubscription, payload: PushPayload): Promise<void> {
      if (privateKey === undefined || vapid.publicKeyBase64url === undefined) {
        throw new Error("web push sender has no usable VAPID private key")
      }
      let audienceOrigin: string
      try {
        audienceOrigin = new URL(subscription.endpoint).origin
      } catch {
        throw new Error("web push delivery failed: subscription endpoint unreadable")
      }
      const expiresAtSeconds = Math.floor(nowFn() / 1000) + VAPID_TOKEN_TTL_SECONDS
      const jwt = signVapidJwt({
        audienceOrigin,
        subject: vapid.subject,
        privateKey,
        expiresAtSeconds,
      })
      let body: Uint8Array
      try {
        body = encryptPushPayload(JSON.stringify(payload), subscription)
      } catch (err) {
        throw new Error(oneLine(err instanceof Error ? err.message : "web push encryption failed"))
      }
      let res: Response
      try {
        res = await fetchFn(subscription.endpoint, {
          method: "POST",
          headers: {
            Authorization: `vapid t=${jwt}, k=${vapid.publicKeyBase64url}`,
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/json",
            TTL: "3600",
            Urgency: "normal",
          },
          body: Buffer.from(body),
        })
      } catch (err) {
        throw new Error(oneLine(err instanceof Error ? err.message : "web push request failed"))
      }
      const status = typeof res.status === "number" ? res.status : 0
      if (status === 404 || status === 410) {
        throw new PushGoneError(subscription.id, `web push endpoint gone (status ${status})`)
      }
      if (status < 200 || status >= 300) {
        throw new Error(`web push failed with status ${status}`)
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Delivery wrapper: onNeedYou + gone-unsubscribe + persisted dedupe +
// lane-transition observation for the daemon duty tick.
// ---------------------------------------------------------------------------

export interface PushDeliveryDeps {
  store: PushStore
  sender?: PushSenderPort | null
  vapidConfigured: boolean
  /** Path of the persisted last-fired record (createPushDelivery reads it
   * lazily and rewrites it whenever a delivery fires). */
  lastFiredPath?: string
  now?: () => number
}

export interface PushDeliveryStatus {
  vapidConfigured: boolean
  subscriptions: number
  lastFired: PushLastFired | null
}

export interface PushDeliveryHandle {
  vapidConfigured: boolean
  firePush(transition: PushTransition): Promise<OnNeedYouResult>
  observeTransitions(
    lanes: readonly { key: string; status: string }[],
    atMs: number,
  ): Promise<OnNeedYouResult[]>
  status(): PushDeliveryStatus
}

export function createPushDelivery(deps: PushDeliveryDeps): PushDeliveryHandle {
  const nowFn = deps.now ?? Date.now
  let lastFiredLoaded = false
  let lastFired: PushLastFired | null = null
  const loadLastFired = (): PushLastFired | null => {
    if (!lastFiredLoaded) {
      lastFiredLoaded = true
      if (deps.lastFiredPath !== undefined) {
        const raw = readJsonSafe<unknown>(deps.lastFiredPath)
        if (isRecord(raw)) {
          const laneKey = raw["laneKey"]
          const to = raw["to"]
          const at = raw["at"]
          if (
            typeof laneKey === "string" &&
            laneKey !== "" &&
            typeof to === "string" &&
            to !== "" &&
            typeof at === "number" &&
            Number.isFinite(at) &&
            at >= 0 &&
            at <= MAX_DATE_MS
          ) {
            lastFired = { laneKey, to, at }
          }
        }
      }
    }
    return lastFired
  }
  const persistLastFired = (record: PushLastFired): void => {
    lastFired = record
    lastFiredLoaded = true
    if (deps.lastFiredPath !== undefined) {
      try {
        atomicWriteJson(deps.lastFiredPath, record)
      } catch {
        // Dedupe persistence is best effort; the in-memory record stands.
      }
    }
  }

  const sender: PushSenderPort | null =
    deps.sender === null || deps.sender === undefined
      ? null
      : {
          async send(subscription: PushSubscription, payload: PushPayload): Promise<void> {
            const inner = deps.sender as PushSenderPort
            try {
              await inner.send(subscription, payload)
            } catch (err) {
              if (err instanceof PushGoneError) {
                try {
                  deps.store.unsubscribe(err.subscriptionId)
                } catch {
                  // Unsubscribe is best effort; the failure still records.
                }
              }
              throw err
            }
          },
        }

  const previousStatuses = new Map<string, string>()

  const handle: PushDeliveryHandle = {
    vapidConfigured: deps.vapidConfigured,
    async firePush(transition: PushTransition): Promise<OnNeedYouResult> {
      const result = await onNeedYou(transition, {
        store: deps.store,
        ...(sender !== null ? { sender } : {}),
        vapidConfigured: deps.vapidConfigured,
        now: nowFn,
        lastFired: loadLastFired(),
      })
      if (result.fired && result.payload !== null) {
        persistLastFired({ laneKey: result.payload.laneKey, to: result.payload.status, at: result.payload.at })
      }
      return result
    },
    async observeTransitions(
      lanes: readonly { key: string; status: string }[],
      atMs: number,
    ): Promise<OnNeedYouResult[]> {
      const results: OnNeedYouResult[] = []
      const seen = new Set<string>()
      for (const lane of lanes) {
        seen.add(lane.key)
        const from = previousStatuses.get(lane.key) ?? "unknown"
        previousStatuses.set(lane.key, lane.status)
        if (from === lane.status) continue
        if (!isNeedsYouStatus(lane.status)) continue
        results.push(await handle.firePush({ laneKey: lane.key, from, to: lane.status, at: atMs }))
      }
      for (const key of [...previousStatuses.keys()]) {
        if (!seen.has(key)) previousStatuses.delete(key)
      }
      return results
    },
    status(): PushDeliveryStatus {
      return {
        vapidConfigured: deps.vapidConfigured,
        subscriptions: deps.store.listSubscriptions().length,
        lastFired: loadLastFired(),
      }
    },
  }
  return handle
}

// ---------------------------------------------------------------------------
// Daemon routes: POST /push/notify, GET /push/status
// ---------------------------------------------------------------------------

export interface PushNotifyRouteContext {
  delivery?: PushDeliveryHandle | null
  agentDir: string
  dataDir?: string
  env?: NodeJS.ProcessEnv
  body?: unknown
  now?: () => number
}

export interface PushNotifyRouteResult {
  status: number
  body: unknown
}

function routeError(message: string): PushNotifyRouteResult {
  return { status: 400, body: { error: oneLine(message) } }
}

/**
 * Handles POST /push/notify {laneKey, from, to, at?} (fires one needs-you
 * delivery through the wired PushDeliveryHandle) and GET /push/status
 * ({vapidConfigured, subscriptions, lastFired?} with no key material).
 * Returns undefined for paths this module does not own. With no delivery
 * handle wired, notify refuses 503 sender_not_configured and status still
 * reports the env-derived VAPID posture plus the stored subscriber count.
 */
export async function handlePushNotifyRoute(
  path: string,
  method: string,
  ctx: PushNotifyRouteContext,
): Promise<PushNotifyRouteResult | undefined> {
  const normalizedPath = (typeof path === "string" ? path : "").split("?")[0] ?? ""
  const trimmedPath =
    normalizedPath.length > 1 && normalizedPath.endsWith("/") ? normalizedPath.slice(0, -1) : normalizedPath
  if (trimmedPath !== "/push/notify" && trimmedPath !== "/push/status") return undefined
  const normalizedMethod = typeof method === "string" ? method.toUpperCase() : ""
  if (trimmedPath === "/push/status") {
    if (normalizedMethod !== "GET") return { status: 405, body: { error: "method not allowed" } }
    try {
      if (ctx.delivery !== undefined && ctx.delivery !== null) {
        const status = ctx.delivery.status()
        return {
          status: 200,
          body: {
            vapidConfigured: status.vapidConfigured,
            subscriptions: status.subscriptions,
            ...(status.lastFired !== null ? { lastFired: status.lastFired } : {}),
          },
        }
      }
      const env = ctx.env ?? process.env
      const vapid = resolveVapidConfig(env)
      const store = createPushStore(ctx.agentDir, ctx.dataDir !== undefined ? { dataDir: ctx.dataDir } : {})
      return {
        status: 200,
        body: { vapidConfigured: vapid.configured, subscriptions: store.listSubscriptions().length },
      }
    } catch {
      return { status: 200, body: { vapidConfigured: false, subscriptions: 0 } }
    }
  }
  if (normalizedMethod !== "POST") return { status: 405, body: { error: "method not allowed" } }
  const body = ctx.body
  if (!isRecord(body)) return routeError("body must be an object with laneKey, from, and to")
  const laneKey = nonEmptyString(body["laneKey"])
  const from = nonEmptyString(body["from"])
  const to = nonEmptyString(body["to"])
  if (laneKey === undefined || from === undefined || to === undefined) {
    return routeError("laneKey, from, and to must be non-empty strings")
  }
  const atRaw = body["at"]
  const at =
    typeof atRaw === "number" && Number.isFinite(atRaw) && atRaw >= 0 && atRaw <= MAX_DATE_MS
      ? atRaw
      : (ctx.now ?? Date.now)()
  if (ctx.delivery === undefined || ctx.delivery === null) {
    return {
      status: 503,
      body: { error: "push delivery not configured", reason: "sender_not_configured", fired: false, queued: 0, delivered: [], failures: [] },
    }
  }
  const result = await ctx.delivery.firePush({ laneKey, from, to, at })
  return { status: 200, body: result }
}

/** Conventional last-fired record path under a dataDir. */
export function pushLastFiredPath(dataDir: string): string {
  return join(dataDir, "dori", "push", "last-fired.json")
}
