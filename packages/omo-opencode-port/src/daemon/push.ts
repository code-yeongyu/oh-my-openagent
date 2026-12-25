// Daemon-only Web Push subscriptions and needs-you delivery
// (DORI-COMPAT-PLAN 2.4 push-relay row, 2.6 push row, 3.6 W5b, 7 W5b exit).
// Push is a companion-daemon surface only: no plugin tool claims, no timers
// in the plugin, and no VAPID material in this module. The caller derives
// vapidConfigured from the presence of its configured env ref names; private
// key values never enter this file and never appear in any result.
//
// Secrecy rules enforced here:
// - Subscription endpoint, keys.p256dh, and keys.auth are stored only in the
//   0600 store file under the data dir (legacy reads under the agent dir).
// - subscribe results carry { id, created } only. Route bodies carry { id }
//   only. listRedacted carries { id, host, createdAt } only: host is the
//   endpoint hostname, never the path, query, or full endpoint.
// - Validation errors name fields and bounds, never input values.
// - Per-subscription sender failures are truncated to one line and scrubbed
//   of that subscription's endpoint and key material before they are kept.
//
// Store layout mirrors src/daemon/registry.ts and queue.ts conventions:
// <dataDir>/dori/push/subscriptions.json (pushStorePath) holds a JSON array
// of records, written atomically (tmp file, fsync, rename) through the
// kernel atomicWriteJson helper with mode 0600. Reads fall back to the
// legacy <agentDir>/dori/push/subscriptions.json (legacyPushStorePath) only
// when the new file does not exist; writes only ever go to the new path.
// A missing file in both places is an empty store; a present but unreadable
// or malformed effective file throws "push subscription store unreadable"
// instead of being silently dropped.

import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { atomicWriteJson, DoriSdkError, readJsonSafe } from "../kernel/dori-helpers.ts"
import { resolvePortDataDir } from "../kernel/paths.ts"

/** Hex chars of sha256(endpoint) used as the subscription id (64 bits). */
export const PUSH_SUBSCRIPTION_ID_LENGTH = 16

export const PUSH_ENDPOINT_MAX_LENGTH = 2048
export const PUSH_P256DH_MIN_LENGTH = 16
export const PUSH_P256DH_MAX_LENGTH = 512
export const PUSH_AUTH_MIN_LENGTH = 8
export const PUSH_AUTH_MAX_LENGTH = 512

/** Re-fire suppression window for the same laneKey + to pair: 15 minutes. */
export const PUSH_DEDUPE_WINDOW_MS = 15 * 60 * 1000

const MAX_DATE_MS = 8_640_000_000_000_000

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PushSubscriptionKeys {
  p256dh: string
  auth: string
}

export interface PushSubscription {
  /** First PUSH_SUBSCRIPTION_ID_LENGTH hex chars of sha256(endpoint). */
  id: string
  endpoint: string
  keys: PushSubscriptionKeys
  createdAt: string
  lastSeenAt?: string
}

export interface PushSubscribeInput {
  endpoint: string
  keys: PushSubscriptionKeys
}

export interface PushSubscribeResult {
  id: string
  created: boolean
}

export interface PushRedactedSubscription {
  id: string
  /** Endpoint hostname only. Never the path, query, or full endpoint. */
  host: string
  createdAt: string
}

export interface PushStoreOptions {
  /** Epoch-millisecond clock for createdAt/lastSeenAt. Default Date.now. */
  now?: () => number
  /**
   * Canonical plugin dataDir for new writes: the store lands at
   * pushStorePath(dataDir). Absent derives from env when env is threaded,
   * else from the explicit agentDir (join(agentDir, "opencode-port")).
   */
  dataDir?: string
  /** Threaded env for dataDir derivation; absent keeps the agentDir seam. */
  env?: NodeJS.ProcessEnv
  /** Threaded home for dataDir derivation when env is threaded. */
  home?: string
}

export interface PushStore {
  readonly agentDir: string
  /** Resolved canonical dataDir that owns new writes. */
  readonly dataDir: string
  /** New store path: pushStorePath(dataDir). */
  readonly path: string
  subscribe(input: PushSubscribeInput): PushSubscribeResult
  unsubscribe(id: string): boolean
  /** Redacted view safe for route responses and status surfaces. */
  listRedacted(): PushRedactedSubscription[]
  /**
   * Full records including endpoint and keys. Daemon-internal only: the
   * injected sender port receives these inside the daemon process, and no
   * caller may serialize them into a route response or log line.
   */
  listSubscriptions(): PushSubscription[]
}

/** Structural port onNeedYou needs from a store. createPushStore satisfies it. */
export interface PushStorePort {
  listSubscriptions(): PushSubscription[]
}

// ---------------------------------------------------------------------------
// Store path and id
// ---------------------------------------------------------------------------

/** Subscription store file: <dataDir>/dori/push/subscriptions.json. */
export function pushStorePath(dataDir: string): string {
  return join(dataDir, "dori", "push", "subscriptions.json")
}

/**
 * Legacy subscription store file: <agentDir>/dori/push/subscriptions.json.
 * Read only as a fallback when the new pushStorePath file does not exist.
 */
export function legacyPushStorePath(agentDir: string): string {
  return join(agentDir, "dori", "push", "subscriptions.json")
}

/** Stable subscription id: first 16 hex chars of sha256(endpoint). */
export function pushSubscriptionId(endpoint: string): string {
  return createHash("sha256").update(endpoint).digest("hex").slice(0, PUSH_SUBSCRIPTION_ID_LENGTH)
}

// ---------------------------------------------------------------------------
// Validation (field problems only; values are never echoed)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function usageError(message: string, hint: string): DoriSdkError {
  return new DoriSdkError("usage", message, { hint })
}

function endpointProblem(value: unknown): string | undefined {
  if (typeof value !== "string") return "endpoint must be a string"
  if (value.trim() === "") return "endpoint must be a non-empty string"
  if (value.length > PUSH_ENDPOINT_MAX_LENGTH) {
    return `endpoint must be at most ${PUSH_ENDPOINT_MAX_LENGTH} characters`
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return "endpoint must be a valid https URL"
  }
  if (url.protocol !== "https:") return "endpoint must use https"
  if (url.hostname === "") return "endpoint hostname must not be empty"
  if (url.username !== "" || url.password !== "") return "endpoint must not embed credentials"
  if (/\s/.test(value)) return "endpoint must not contain whitespace"
  return undefined
}

function keyProblem(value: unknown, field: string, min: number, max: number): string | undefined {
  if (typeof value !== "string") return `${field} must be a string`
  if (value.length < min || value.length > max) return `${field} must be a string of ${min} to ${max} characters`
  if (/\s/.test(value)) return `${field} must not contain whitespace`
  return undefined
}

function parseSubscribeInput(input: unknown): PushSubscribeInput {
  if (!isRecord(input)) {
    throw usageError("body must be an object with endpoint and keys", "Pass { endpoint, keys: { p256dh, auth } }.")
  }
  const endpoint = input["endpoint"]
  const endpointIssue = endpointProblem(endpoint)
  if (endpointIssue !== undefined) {
    throw usageError(endpointIssue, "Pass a valid https push endpoint URL without embedded credentials.")
  }
  const keys = input["keys"]
  if (!isRecord(keys)) {
    throw usageError("keys must be an object with p256dh and auth", "Pass keys.p256dh and keys.auth from the browser subscription.")
  }
  const p256dh = keys["p256dh"]
  const p256dhIssue = keyProblem(p256dh, "keys.p256dh", PUSH_P256DH_MIN_LENGTH, PUSH_P256DH_MAX_LENGTH)
  if (p256dhIssue !== undefined) {
    throw usageError(p256dhIssue, "Pass the p256dh key from the browser subscription object.")
  }
  const auth = keys["auth"]
  const authIssue = keyProblem(auth, "keys.auth", PUSH_AUTH_MIN_LENGTH, PUSH_AUTH_MAX_LENGTH)
  if (authIssue !== undefined) {
    throw usageError(authIssue, "Pass the auth key from the browser subscription object.")
  }
  // Both values passed the typeof checks above, so they are strings here.
  return { endpoint: endpoint as string, keys: { p256dh: p256dh as string, auth: auth as string } }
}

function assertAgentDir(agentDir: unknown): string {
  if (typeof agentDir !== "string" || agentDir.trim() === "") {
    throw usageError("agentDir required", "Pass the canonical agent dir that owns the push store.")
  }
  return agentDir
}

function hostnameOf(endpoint: string): string {
  try {
    return new URL(endpoint).hostname
  } catch {
    return ""
  }
}

function cloneSubscription(record: PushSubscription): PushSubscription {
  return {
    id: record.id,
    endpoint: record.endpoint,
    keys: { p256dh: record.keys.p256dh, auth: record.keys.auth },
    createdAt: record.createdAt,
    ...(record.lastSeenAt !== undefined ? { lastSeenAt: record.lastSeenAt } : {}),
  }
}

// ---------------------------------------------------------------------------
// Store load/save
// ---------------------------------------------------------------------------

function unreadableError(): Error {
  return new Error("push subscription store unreadable")
}

function parseStoredSubscription(raw: unknown): PushSubscription {
  if (!isRecord(raw)) throw unreadableError()
  const endpoint = raw["endpoint"]
  if (endpointProblem(endpoint) !== undefined) throw unreadableError()
  const endpointText = endpoint as string
  const id = raw["id"]
  if (typeof id !== "string" || id !== pushSubscriptionId(endpointText)) throw unreadableError()
  const keys = raw["keys"]
  if (!isRecord(keys)) throw unreadableError()
  const p256dh = keys["p256dh"]
  const auth = keys["auth"]
  if (keyProblem(p256dh, "keys.p256dh", PUSH_P256DH_MIN_LENGTH, PUSH_P256DH_MAX_LENGTH) !== undefined) {
    throw unreadableError()
  }
  if (keyProblem(auth, "keys.auth", PUSH_AUTH_MIN_LENGTH, PUSH_AUTH_MAX_LENGTH) !== undefined) {
    throw unreadableError()
  }
  const createdAt = raw["createdAt"]
  if (typeof createdAt !== "string" || createdAt === "") throw unreadableError()
  const lastSeenAt = raw["lastSeenAt"]
  if (lastSeenAt !== undefined && (typeof lastSeenAt !== "string" || lastSeenAt === "")) throw unreadableError()
  return {
    id,
    endpoint: endpointText,
    keys: { p256dh: p256dh as string, auth: auth as string },
    createdAt,
    ...(typeof lastSeenAt === "string" ? { lastSeenAt } : {}),
  }
}

/**
 * Resolves the canonical dataDir for new writes. Explicit dataDir wins.
 * Threaded env (or home) derives through resolvePortDataDir: the agent dir
 * trio env keeps join(agentDir, "opencode-port"), unset trio uses the XDG
 * data root. With neither threaded, the explicit agentDir seam is preserved
 * as join(agentDir, "opencode-port") so direct tmp agent dir callers stay
 * hermetic; route callers resolve their dataDir explicitly (see below).
 */
function resolvePushDataDir(agentDir: string, options: PushStoreOptions): string {
  if (typeof options.dataDir === "string" && options.dataDir.trim() !== "") return options.dataDir
  if (options.env !== undefined || options.home !== undefined) {
    return resolvePortDataDir({ env: options.env ?? process.env, home: options.home, agentDir })
  }
  return join(agentDir, "opencode-port")
}

function loadResolvedPushSubscriptions(agentDir: string, dataDir: string): PushSubscription[] {
  const path = pushStorePath(dataDir)
  const legacyPath = legacyPushStorePath(agentDir)
  const effectivePath = existsSync(path) ? path : existsSync(legacyPath) ? legacyPath : undefined
  if (effectivePath === undefined) return []
  const raw = readJsonSafe<unknown>(effectivePath)
  if (raw === undefined || !Array.isArray(raw)) throw unreadableError()
  return raw.map((entry) => parseStoredSubscription(entry))
}

/**
 * Loads all subscriptions for an agent dir. The new dataDir file wins when
 * present; a legacy-only agentDir file is read as a fallback. Missing files
 * in both places give [].
 */
export function loadPushSubscriptions(agentDir: string, options: PushStoreOptions = {}): PushSubscription[] {
  const dir = assertAgentDir(agentDir)
  return loadResolvedPushSubscriptions(dir, resolvePushDataDir(dir, options))
}

function savePushSubscriptions(dataDir: string, subscriptions: PushSubscription[]): void {
  atomicWriteJson(pushStorePath(dataDir), subscriptions.map(cloneSubscription), { mode: 0o600 })
}

/**
 * Creates the push subscription store for one agent dir. Loads read the new
 * dataDir file first and fall back to the legacy agentDir file; writes only
 * go to the new dataDir file. subscribe upserts by exact endpoint string:
 * a repeat subscribe keeps the stable id and createdAt, refreshes the keys
 * and lastSeenAt, and reports created:false.
 */
export function createPushStore(agentDir: string, options: PushStoreOptions = {}): PushStore {
  const dir = assertAgentDir(agentDir)
  if (options.now !== undefined && typeof options.now !== "function") {
    throw usageError("now must be a clock function", "Pass now as a () => number clock or omit it for Date.now.")
  }
  const nowFn: () => number = options.now ?? Date.now
  const dataDir = resolvePushDataDir(dir, options)
  const path = pushStorePath(dataDir)
  const stamp = (): string => {
    const value = nowFn()
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_DATE_MS) {
      throw usageError("now must return a finite epoch-millisecond number", "Pass now returning epoch milliseconds.")
    }
    return new Date(value).toISOString()
  }
  return {
    agentDir: dir,
    dataDir,
    path,
    subscribe(input: PushSubscribeInput): PushSubscribeResult {
      const parsed = parseSubscribeInput(input)
      const subscriptions = loadResolvedPushSubscriptions(dir, dataDir)
      const at = stamp()
      const index = subscriptions.findIndex((record) => record.endpoint === parsed.endpoint)
      if (index >= 0) {
        const existing = subscriptions[index] as PushSubscription
        subscriptions[index] = { ...existing, keys: { ...parsed.keys }, lastSeenAt: at }
        savePushSubscriptions(dataDir, subscriptions)
        return { id: existing.id, created: false }
      }
      const record: PushSubscription = {
        id: pushSubscriptionId(parsed.endpoint),
        endpoint: parsed.endpoint,
        keys: { ...parsed.keys },
        createdAt: at,
        lastSeenAt: at,
      }
      subscriptions.push(record)
      savePushSubscriptions(dataDir, subscriptions)
      return { id: record.id, created: true }
    },
    unsubscribe(id: string): boolean {
      if (typeof id !== "string" || id === "") return false
      const subscriptions = loadResolvedPushSubscriptions(dir, dataDir)
      const index = subscriptions.findIndex((record) => record.id === id)
      if (index < 0) return false
      subscriptions.splice(index, 1)
      savePushSubscriptions(dataDir, subscriptions)
      return true
    },
    listRedacted(): PushRedactedSubscription[] {
      return loadResolvedPushSubscriptions(dir, dataDir).map((record) => ({
        id: record.id,
        host: hostnameOf(record.endpoint),
        createdAt: record.createdAt,
      }))
    },
    listSubscriptions(): PushSubscription[] {
      return loadResolvedPushSubscriptions(dir, dataDir).map(cloneSubscription)
    },
  }
}

/** Standalone subscribe against an agent dir (creates a short-lived store). */
export function subscribePush(
  agentDir: string,
  input: PushSubscribeInput,
  options: PushStoreOptions = {},
): PushSubscribeResult {
  return createPushStore(agentDir, options).subscribe(input)
}

/** Standalone unsubscribe against an agent dir. True when a record was removed. */
export function unsubscribePush(agentDir: string, id: string, options: PushStoreOptions = {}): boolean {
  return createPushStore(agentDir, options).unsubscribe(id)
}

/** Standalone redacted list against an agent dir. Never carries key material. */
export function listRedactedPushSubscriptions(agentDir: string, options: PushStoreOptions = {}): PushRedactedSubscription[] {
  return loadPushSubscriptions(agentDir, options).map((record) => ({
    id: record.id,
    host: hostnameOf(record.endpoint),
    createdAt: record.createdAt,
  }))
}

// ---------------------------------------------------------------------------
// Needs-you trigger (pure): transition table and dedupe
// ---------------------------------------------------------------------------

/**
 * Lane statuses that mean a human is needed. "waiting" is the duty-loop
 * waiting state (see dori-watchers waiting lanes) and "ready" is the
 * evidence-gated ready state (see dori-lanes lane statuses).
 */
export const NEEDS_YOU_STATUSES = ["waiting", "ready"] as const

export type NeedsYouStatus = (typeof NEEDS_YOU_STATUSES)[number]

export function isNeedsYouStatus(status: string): status is NeedsYouStatus {
  return (NEEDS_YOU_STATUSES as readonly string[]).includes(status)
}

export interface PushTransition {
  laneKey: string
  from: string
  to: string
  /** Epoch milliseconds when the transition was observed. */
  at: number
}

export interface PushLastFired {
  laneKey: string
  to: string
  at: number
}

export type PushTriggerReason = "fire" | "not_needs_you_transition" | "deduped" | "invalid_transition"

export interface PushTriggerEvaluation {
  fire: boolean
  reason: PushTriggerReason
}

function normalizeTransition(value: unknown): PushTransition | undefined {
  if (!isRecord(value)) return undefined
  const laneKey = value["laneKey"]
  const from = value["from"]
  const to = value["to"]
  const at = value["at"]
  if (typeof laneKey !== "string" || laneKey.trim() === "") return undefined
  if (typeof from !== "string" || from.trim() === "") return undefined
  if (typeof to !== "string" || to.trim() === "") return undefined
  if (typeof at !== "number" || !Number.isFinite(at) || at < 0 || at > MAX_DATE_MS) return undefined
  return { laneKey, from, to, at }
}

function resolveDedupeWindowMs(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : PUSH_DEDUPE_WINDOW_MS
}

/**
 * Pure trigger decision. Status matching is exact (canonical lane statuses
 * are lowercase; no case folding). Table:
 *
 *   from              to                result
 *   non-needs-you     waiting | ready   fire, unless deduped (below)
 *   needs-you         anything          no (already needs-you)
 *   anything          non-needs-you     no
 *   invalid fields                      no (invalid_transition)
 *
 * Dedupe: when lastFired holds the same laneKey and the same to, a new
 * transition is suppressed while at - lastFired.at is inside the window
 * (default PUSH_DEDUPE_WINDOW_MS, 15 minutes). Exactly at the window
 * boundary the transition fires again. An out-of-order at earlier than
 * lastFired.at is also suppressed. A different laneKey, or the same lane
 * moving to the other needs-you status, is a different dedupe key and
 * fires. The caller persists the last fired record; this fn keeps no state.
 */
export function evaluatePushTrigger(
  transition: PushTransition,
  lastFired?: PushLastFired | null,
  dedupeWindowMs?: number,
): PushTriggerEvaluation {
  const normalized = normalizeTransition(transition)
  if (normalized === undefined) return { fire: false, reason: "invalid_transition" }
  if (isNeedsYouStatus(normalized.from) || !isNeedsYouStatus(normalized.to)) {
    return { fire: false, reason: "not_needs_you_transition" }
  }
  if (isRecord(lastFired)) {
    const lastLane = lastFired["laneKey"]
    const lastTo = lastFired["to"]
    const lastAt = lastFired["at"]
    if (
      lastLane === normalized.laneKey &&
      lastTo === normalized.to &&
      typeof lastAt === "number" &&
      Number.isFinite(lastAt) &&
      lastAt >= 0 &&
      (normalized.at < lastAt || normalized.at - lastAt < resolveDedupeWindowMs(dedupeWindowMs))
    ) {
      return { fire: false, reason: "deduped" }
    }
  }
  return { fire: true, reason: "fire" }
}

/** Boolean form of evaluatePushTrigger. */
export function shouldFire(
  transition: PushTransition,
  lastFired?: PushLastFired | null,
  dedupeWindowMs?: number,
): boolean {
  return evaluatePushTrigger(transition, lastFired, dedupeWindowMs).fire
}

// ---------------------------------------------------------------------------
// Payload and delivery
// ---------------------------------------------------------------------------

export interface PushPayload {
  title: string
  laneKey: string
  status: string
  at: number
}

/** Pure payload builder for a transition that fired. */
export function buildPushPayload(transition: PushTransition): PushPayload {
  return {
    title: `Lane ${transition.to}: ${transition.laneKey}`,
    laneKey: transition.laneKey,
    status: transition.to,
    at: transition.at,
  }
}

/**
 * Injected WebPush sender port. Implementations deliver inside the daemon
 * process (for example RFC 8291 encryption plus an HTTPS POST to the
 * endpoint, signed with the VAPID private key loaded from env refs by the
 * integrator). This module never performs network I/O itself.
 */
export interface PushSenderPort {
  send(subscription: PushSubscription, payload: PushPayload): Promise<void> | void
}

export interface PushDeliveryFailure {
  id: string
  error: string
}

export interface OnNeedYouDeps {
  store: PushStorePort
  sender?: PushSenderPort | null
  /** True when the integrator found VAPID env refs configured. Values stay out. */
  vapidConfigured: boolean
  /** Fallback epoch ms (or clock) used only when transition.at is invalid. */
  now?: number | (() => number)
  /** Last fired record for dedupe, as evaluatePushTrigger takes it. */
  lastFired?: PushLastFired | null
  dedupeWindowMs?: number
}

export type OnNeedYouReason =
  | PushTriggerReason
  | "sender_not_configured"
  | "vapid_not_configured"
  | "no_subscriptions"
  | "delivery_failed"

export interface OnNeedYouResult {
  fired: boolean
  reason: OnNeedYouReason
  /**
   * Subscriptions held back because delivery is not configured (sender or
   * VAPID absent). Zero once sending was attempted, and zero when the
   * trigger itself did not fire.
   */
  queued: number
  /** Ids the sender accepted, in store order. */
  delivered: string[]
  /** Per-subscription failures; error text is truncated and scrubbed. */
  failures: PushDeliveryFailure[]
  /** Payload when the trigger qualified, otherwise null. */
  payload: PushPayload | null
}

function scrubbedFailureError(error: unknown, subscription: PushSubscription): string {
  const raw = error instanceof Error ? error.message : String(error)
  const secrets = [subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
    .filter((secret) => secret !== "")
    .sort((a, b) => b.length - a.length)
  let scrubbed = raw
  for (const secret of secrets) scrubbed = scrubbed.split(secret).join("[redacted]")
  const oneLine = scrubbed.replace(/\s+/g, " ").trim().slice(0, 200)
  return oneLine === "" ? "delivery failed" : oneLine
}

function resolveNowValue(now: number | (() => number) | undefined): number | undefined {
  if (now === undefined) return undefined
  const value = typeof now === "function" ? now() : now
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_DATE_MS ? value : undefined
}

function noFireResult(reason: OnNeedYouReason, queued: number, payload: PushPayload | null): OnNeedYouResult {
  return { fired: false, reason, queued, delivered: [], failures: [], payload }
}

/**
 * Delivers one needs-you transition to every stored subscription.
 *
 * Order of refusal, all honest about what did not happen:
 * - trigger does not qualify (see evaluatePushTrigger): fired:false with
 *   that reason, queued:0, payload:null, sender never called.
 * - no subscriptions: fired:false, reason:"no_subscriptions", queued:0.
 * - vapidConfigured is not true: fired:false, reason:"vapid_not_configured",
 *   queued:<subscription count>, sender never called.
 * - sender absent: fired:false, reason:"sender_not_configured",
 *   queued:<subscription count>.
 * - otherwise each subscription is sent in store order; a throwing sender
 *   collects { id, error } for that subscription only and the rest still
 *   send. fired is true when at least one subscription was delivered;
 *   when every send throws, reason is "delivery_failed".
 *
 * This fn is stateless: when the result fired, the integrator persists
 * { laneKey, to, at } from the payload as the next lastFired for dedupe.
 * An unreadable store throws; sender failures never do.
 */
export async function onNeedYou(transition: PushTransition, deps: OnNeedYouDeps): Promise<OnNeedYouResult> {
  let normalized = normalizeTransition(transition)
  if (normalized === undefined && isRecord(transition)) {
    const fallbackAt = resolveNowValue(deps.now)
    if (fallbackAt !== undefined) normalized = normalizeTransition({ ...transition, at: fallbackAt })
  }
  if (normalized === undefined) return noFireResult("invalid_transition", 0, null)
  const evaluation = evaluatePushTrigger(normalized, deps.lastFired ?? undefined, deps.dedupeWindowMs)
  if (!evaluation.fire) return noFireResult(evaluation.reason, 0, null)
  const payload = buildPushPayload(normalized)
  const subscriptions = deps.store.listSubscriptions()
  if (subscriptions.length === 0) return noFireResult("no_subscriptions", 0, payload)
  if (deps.vapidConfigured !== true) return noFireResult("vapid_not_configured", subscriptions.length, payload)
  const sender = deps.sender
  if (sender === null || sender === undefined || typeof sender.send !== "function") {
    return noFireResult("sender_not_configured", subscriptions.length, payload)
  }
  const delivered: string[] = []
  const failures: PushDeliveryFailure[] = []
  for (const subscription of subscriptions) {
    try {
      await sender.send(cloneSubscription(subscription), payload)
      delivered.push(subscription.id)
    } catch (error) {
      failures.push({ id: subscription.id, error: scrubbedFailureError(error, subscription) })
    }
  }
  return {
    fired: delivered.length > 0,
    reason: delivered.length > 0 ? "fire" : "delivery_failed",
    queued: 0,
    delivered,
    failures,
    payload,
  }
}

// ---------------------------------------------------------------------------
// Daemon route (integrator wires this into src/daemon/server.ts)
// ---------------------------------------------------------------------------

export interface PushRouteDeps {
  /** Store override; defaults to createPushStore(agentDir) with deps.now. */
  store?: PushStore
  now?: () => number
  /**
   * Canonical plugin dataDir for the default store; new writes land at
   * pushStorePath(dataDir). Absent derives via resolvePortDataDir from
   * deps.env (or process.env when env is also absent) with the route
   * agentDir as the explicit seam. The daemon integrator threads the
   * daemon dataDir here when it owns one.
   */
  dataDir?: string
  /** Threaded env used only when dataDir is absent. */
  env?: NodeJS.ProcessEnv
}

function resolveRouteDataDir(agentDir: string, deps: PushRouteDeps | undefined): string {
  if (typeof deps?.dataDir === "string" && deps.dataDir.trim() !== "") return deps.dataDir
  return resolvePortDataDir({ env: deps?.env ?? process.env, agentDir })
}

export interface PushRouteResult {
  status: number
  body: unknown
}

const KNOWN_PUSH_PATHS = new Set(["/push/subscribe", "/push/subscriptions"])

function normalizeRoutePath(path: string): string {
  const withoutQuery = (typeof path === "string" ? path : "").split("?")[0] ?? ""
  return withoutQuery.length > 1 && withoutQuery.endsWith("/") ? withoutQuery.slice(0, -1) : withoutQuery
}

function methodNotAllowed(): PushRouteResult {
  return { status: 405, body: { error: "method not allowed" } }
}

function badRequest(message: string): PushRouteResult {
  return { status: 400, body: { error: message } }
}

function routeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : "internal error"
  const oneLine = raw.replace(/\s+/g, " ").trim().slice(0, 200)
  return oneLine === "" ? "internal error" : oneLine
}

/**
 * Handles the push daemon routes. Returns undefined for any path this
 * module does not own so the integrator falls through to the existing
 * daemon routes. Known paths with the wrong method give the server.ts
 * 405 shape { error: "method not allowed" }.
 *
 * Routes:
 *   POST   /push/subscribe     body { endpoint, keys: { p256dh, auth } }
 *                              201 { id } when created, 200 { id } when the
 *                              endpoint already had a subscription;
 *                              400 { error } on invalid input (no key echo)
 *   DELETE /push/subscribe     body { id }
 *                              200 { removed: boolean }; 400 when the id
 *                              field is missing or not a non-empty string
 *   GET    /push/subscriptions 200 { count, subscriptions: listRedacted() }
 *                              Daemon status parity read, mirroring
 *                              GET /devices in server.ts: counts and
 *                              redacted rows only, never keys or endpoints.
 *
 * Signature: handlePushRoute(path, method, agentDir, body?, deps?)
 * Integrator wiring in server.ts handleRequest (the server keeps its
 * loopback guard, 1 MB body cap, and JSON parse before this call):
 *   const routed = handlePushRoute(path, method, agentDir, parsedBody)
 *   if (routed !== undefined) return jsonResponse(routed.body, routed.status)
 * With no deps, the default store derives its dataDir inside this module
 * via resolvePortDataDir({ env: process.env, agentDir }): new writes land
 * at pushStorePath(dataDir), and reads fall back to the legacy
 * legacyPushStorePath(agentDir) file when the new file is absent. Pass
 * deps.dataDir to pin the daemon dataDir explicitly.
 */
export function handlePushRoute(
  path: string,
  method: string,
  agentDir: string,
  body?: unknown,
  deps?: PushRouteDeps,
): PushRouteResult | undefined {
  const normalizedPath = normalizeRoutePath(path)
  if (!KNOWN_PUSH_PATHS.has(normalizedPath)) return undefined
  const normalizedMethod = typeof method === "string" ? method.toUpperCase() : ""
  try {
    const store =
      deps?.store ??
      createPushStore(agentDir, {
        ...(deps?.now !== undefined ? { now: deps.now } : {}),
        dataDir: resolveRouteDataDir(agentDir, deps),
      })
    if (normalizedPath === "/push/subscribe") {
      if (normalizedMethod === "POST") {
        const input = parseSubscribeInput(body)
        const result = store.subscribe(input)
        return { status: result.created ? 201 : 200, body: { id: result.id } }
      }
      if (normalizedMethod === "DELETE") {
        if (!isRecord(body)) return badRequest("body must be an object with id")
        const id = body["id"]
        if (typeof id !== "string" || id.trim() === "") return badRequest("id must be a non-empty string")
        return { status: 200, body: { removed: store.unsubscribe(id) } }
      }
      return methodNotAllowed()
    }
    // normalizedPath === "/push/subscriptions"
    if (normalizedMethod !== "GET") return methodNotAllowed()
    const subscriptions = store.listRedacted()
    return { status: 200, body: { count: subscriptions.length, subscriptions } }
  } catch (error) {
    if (error instanceof DoriSdkError && error.kind === "usage") return badRequest(error.message)
    return { status: 500, body: { error: routeErrorMessage(error) } }
  }
}
