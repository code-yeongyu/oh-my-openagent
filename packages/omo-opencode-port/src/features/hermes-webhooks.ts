// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: hermes-agent gateway/platforms/webhook.py (generic
// multi-route adapter: HMAC-signed POSTs, per-route templates, events
// filter, deliver/deliver_only/cron_job/mirror_to_session modes;
// HMAC V2 binds a timestamp, body-only V1 rejected, body-size caps
// before reading, per-route rate limiting, delivery-id idempotency),
// webhook_filters.py (declarative payload filters),
// webhook_coalesce.py (debounce to latest; quiet 30s, max wait 300s),
// webhook_batch.py (cron_job batches keep every event; atomic claim),
// webhook_replay.py (restart-safe receipts written BEFORE the effect;
// MAX_RECEIPTS=4096; unreadable ledger fails closed),
// webhook_delivery.py + gateway/webhook_targets.py (validated
// destinations; log/github_comment are non-platform targets),
// msgraph_webhook.py (client-state validation, bounded deque),
// webhook_mcp_events.py (MCP events ride the same route engine).
// W8 rows H549-H557 (S5-H01..H09). Pure handler over injected deps:
// (rawBody, headers, deps) -> {status, body, code}. Secrets resolve
// only inside the injected route-secret dep and never appear in any
// result, log, or URL.

import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { GATEWAY_PLATFORM_IDS, isLeftCorePlatformName } from "./hermes-gateway-core.ts"
import type { HermesStateHandle } from "./hermes-state-db.ts"

export const WEBHOOK_MAX_BODY_BYTES = 1_048_576
export const WEBHOOK_MAX_RECEIPTS = 4096
export const WEBHOOK_DEFAULT_TOLERANCE_SEC = 300

// ---------------------------------------------------------------------------
// HMAC-SHA256 signature verification (H02): V2 binds timestamp + "." + body
// ---------------------------------------------------------------------------

export function computeWebhookHmacHex(secret: string, timestampSec: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestampSec}.${rawBody}`).digest("hex")
}

export type WebhookSignatureVerdict =
  | { ok: true }
  | { ok: false; code: "bad_signature" | "expired_timestamp" | "missing_signature" | "missing_timestamp"; error: string }

function timingSafeHexEqual(expectedHex: string, providedHex: string): boolean {
  const expected = Buffer.from(expectedHex, "utf8")
  const provided = Buffer.from(providedHex.toLowerCase(), "utf8")
  if (expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export function verifyWebhookSignature(input: {
  secret: string
  rawBody: string
  signature: string | undefined
  timestampSec: number | undefined
  nowSec: number
  toleranceSec?: number
}): WebhookSignatureVerdict {
  const tolerance = input.toleranceSec ?? WEBHOOK_DEFAULT_TOLERANCE_SEC
  if (input.signature === undefined || input.signature === "") {
    return { ok: false, code: "missing_signature", error: "missing_signature: webhook signature header is required" }
  }
  if (input.timestampSec === undefined || !Number.isFinite(input.timestampSec)) {
    return { ok: false, code: "missing_timestamp", error: "missing_timestamp: a numeric timestamp binding the signature is required (body-only V1 signatures never expire and are refused)" }
  }
  if (Math.abs(input.nowSec - input.timestampSec) > tolerance) {
    return { ok: false, code: "expired_timestamp", error: "expired_timestamp: webhook timestamp is outside the replay window" }
  }
  const provided = input.signature.startsWith("sha256=") ? input.signature.slice("sha256=".length) : input.signature
  const expected = computeWebhookHmacHex(input.secret, input.timestampSec, input.rawBody)
  if (!timingSafeHexEqual(expected, provided)) {
    return { ok: false, code: "bad_signature", error: "bad_signature: webhook HMAC-SHA256 verification failed" }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Route config + templates + filters (H01/H03/H07)
// ---------------------------------------------------------------------------

export type WebhookRouteMode = "deliver" | "deliver_only" | "cron_job" | "agent"

export interface HermesWebhookRoute {
  name: string
  path: string
  mode: WebhookRouteMode
  /** Exact secret REF name (W1 store); the daemon resolves it, this module never logs values. */
  secretRefName?: string
  events?: readonly string[]
  template?: string
  skills?: readonly string[]
  deliverTarget?: string
  deliverExtra?: Record<string, unknown>
  cronJobId?: string
  mirrorToSession?: string
  /** Declarative dot-path equality filters (H03). */
  filters?: Record<string, unknown>
  coalesce?: { quietSeconds: number; maxWaitSeconds: number; keyPath: string }
  batch?: { quietSeconds: number; maxEvents: number }
  maxBodyBytes?: number
}

export function renderWebhookTemplate(template: string, payload: unknown): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_match, path: string) => {
    let cursor: unknown = payload
    for (const part of path.split(".")) {
      if (cursor === null || typeof cursor !== "object") return ""
      cursor = (cursor as Record<string, unknown>)[part]
    }
    return cursor === undefined || cursor === null ? "" : String(cursor)
  })
}

function lookupPath(payload: unknown, path: string): unknown {
  let cursor: unknown = payload
  for (const part of path.split(".")) {
    if (cursor === null || typeof cursor !== "object") return undefined
    cursor = (cursor as Record<string, unknown>)[part]
  }
  return cursor
}

export function webhookFiltersPass(payload: unknown, filters: Record<string, unknown> | undefined): boolean {
  if (filters === undefined) return true
  for (const [path, expected] of Object.entries(filters)) {
    if (lookupPath(payload, path) !== expected) return false
  }
  return true
}

export const NON_PLATFORM_DELIVER_TARGETS: ReadonlySet<string> = new Set(["log", "github_comment"])

/** Validated destinations (H07): built-in 21 + plugin-registered extras + left-core names. */
export function isKnownDeliverPlatform(name: string, extraPlugins: readonly string[] = []): boolean {
  if (NON_PLATFORM_DELIVER_TARGETS.has(name)) return false
  if ((GATEWAY_PLATFORM_IDS as readonly string[]).includes(name)) return true
  if (isLeftCorePlatformName(name)) return true
  return extraPlugins.includes(name)
}

export function webhookRouteDigest(route: HermesWebhookRoute): string {
  const canonical = JSON.stringify(route, Object.keys(route).sort())
  return createHash("sha256").update(canonical).digest("hex")
}

// ---------------------------------------------------------------------------
// Replay receipts (H06): persistent store, written BEFORE dispatch
// ---------------------------------------------------------------------------

export interface WebhookReceipt {
  deliveryId: string
  routeName: string
  routeDigest: string
  receivedAtMs: number
  dispatched: boolean
}

export interface WebhookReceiptStore {
  has(deliveryId: string): Promise<boolean> | boolean
  record(receipt: WebhookReceipt): Promise<void> | void
  prune(maxReceipts?: number): Promise<void> | void
}

export class InMemoryWebhookReceiptStore implements WebhookReceiptStore {
  private readonly rows = new Map<string, WebhookReceipt>()
  has(deliveryId: string): boolean {
    return this.rows.has(deliveryId)
  }
  record(receipt: WebhookReceipt): void {
    this.rows.set(receipt.deliveryId, receipt)
    this.prune()
  }
  prune(maxReceipts: number = WEBHOOK_MAX_RECEIPTS): void {
    while (this.rows.size > maxReceipts) {
      const oldest = this.rows.keys().next().value
      if (oldest === undefined) break
      this.rows.delete(oldest)
    }
  }
  get(deliveryId: string): WebhookReceipt | null {
    return this.rows.get(deliveryId) ?? null
  }
}

/** Receipts over the W3 gateway_routing table (scope webhook-receipts). */
export function stateDbWebhookReceiptStore(handle: HermesStateHandle): WebhookReceiptStore {
  const order: string[] = []
  return {
    async has(deliveryId: string): Promise<boolean> {
      return (await handle.getGatewayRouting("webhook-receipts", deliveryId)) !== null
    },
    async record(receipt: WebhookReceipt): Promise<void> {
      handle.setGatewayRouting({
        scope: "webhook-receipts",
        sessionKey: receipt.deliveryId,
        entryJson: JSON.stringify(receipt),
      })
      order.push(receipt.deliveryId)
    },
    async prune(maxReceipts: number = WEBHOOK_MAX_RECEIPTS): Promise<void> {
      while (order.length > maxReceipts) {
        const oldest = order.shift()!
        handle.setGatewayRouting({ scope: "webhook-receipts", sessionKey: oldest, entryJson: JSON.stringify({ pruned: true }) })
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Coalescing (H04) + batching (H05): pure state machines, injected clock
// ---------------------------------------------------------------------------

export interface CoalescedEvent {
  key: string
  deliveryId: string
  payload: unknown
  firstSeenMs: number
  lastSeenMs: number
}

export class WebhookCoalescer {
  private readonly pending = new Map<string, CoalescedEvent>()
  constructor(private readonly quietSeconds: number, private readonly maxWaitSeconds: number) {}
  /** Latest event wins per key; returns the superseded delivery id when one was replaced. */
  ingest(key: string, deliveryId: string, payload: unknown, nowMs: number): { supersededDeliveryId: string | null } {
    const existing = this.pending.get(key)
    this.pending.set(key, { key, deliveryId, payload, firstSeenMs: existing?.firstSeenMs ?? nowMs, lastSeenMs: nowMs })
    return { supersededDeliveryId: existing !== undefined && existing.deliveryId !== deliveryId ? existing.deliveryId : null }
  }
  /** Events past the quiet window (or the max wait bound) flush; each key yields its latest only. */
  flushDue(nowMs: number): CoalescedEvent[] {
    const due: CoalescedEvent[] = []
    for (const [key, event] of [...this.pending.entries()]) {
      const quietElapsed = nowMs - event.lastSeenMs >= this.quietSeconds * 1000
      const maxWaitElapsed = nowMs - event.firstSeenMs >= this.maxWaitSeconds * 1000
      if (quietElapsed || maxWaitElapsed) {
        due.push(event)
        this.pending.delete(key)
      }
    }
    return due
  }
  pendingCount(): number {
    return this.pending.size
  }
}

export class WebhookBatcher {
  private events: Array<{ deliveryId: string; payload: unknown; atMs: number }> = []
  private claimed = false
  constructor(
    private readonly quietSeconds: number,
    private readonly maxEvents: number,
  ) {}
  add(deliveryId: string, payload: unknown, nowMs: number): void {
    this.events.push({ deliveryId, payload, atMs: nowMs })
  }
  /** Atomic claim: timer, cap, and manual flush cannot double-start one batch (H05). */
  tryClaim(nowMs: number, manual = false): Array<{ deliveryId: string; payload: unknown; atMs: number }> | null {
    if (this.claimed || this.events.length === 0) return null
    const lastAt = this.events[this.events.length - 1]!.atMs
    const quietElapsed = nowMs - lastAt >= this.quietSeconds * 1000
    if (!manual && !quietElapsed && this.events.length < this.maxEvents) return null
    this.claimed = true
    const batch = this.events
    this.events = []
    this.claimed = false
    return batch
  }
  size(): number {
    return this.events.length
  }
}

// ---------------------------------------------------------------------------
// Microsoft Graph notifications (H08)
// ---------------------------------------------------------------------------

export const GRAPH_MAX_RECENT_NOTIFICATIONS = 256

export function validateGraphNotification(
  payload: unknown,
  expectedClientState: string,
): { ok: true; subscriptionId: string } | { ok: false; code: string; error: string } {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, code: "graph_bad_payload", error: "graph_bad_payload: notification payload must be an object" }
  }
  const rec = payload as Record<string, unknown>
  const value = rec["value"]
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, code: "graph_empty", error: "graph_empty: notification carries no change entries" }
  }
  const first = value[0] as Record<string, unknown>
  if (first["clientState"] !== expectedClientState) {
    return { ok: false, code: "graph_client_state_mismatch", error: "graph_client_state_mismatch: client state validation failed" }
  }
  return { ok: true, subscriptionId: typeof first["subscriptionId"] === "string" ? (first["subscriptionId"] as string) : "" }
}

export class GraphNotificationDeque {
  private readonly items: unknown[] = []
  push(item: unknown): void {
    this.items.push(item)
    while (this.items.length > GRAPH_MAX_RECENT_NOTIFICATIONS) this.items.shift()
  }
  list(): unknown[] {
    return [...this.items]
  }
}

// ---------------------------------------------------------------------------
// Handler (H01/H02/H06/H09)
// ---------------------------------------------------------------------------

export interface HermesWebhookDeps {
  routes: readonly HermesWebhookRoute[]
  /** Resolves the route secret VALUE in-process (daemon/W1 store). Never logged by this module. */
  getRouteSecret?: (route: HermesWebhookRoute) => string | null | undefined
  receipts: WebhookReceiptStore
  deliver?: (input: { route: HermesWebhookRoute; prompt: string; payload: unknown }) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string }
  fireCronJob?: (input: { route: HermesWebhookRoute; prompt: string; payload: unknown }) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string }
  runAgent?: (input: { route: HermesWebhookRoute; prompt: string; payload: unknown }) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string }
  coalescer?: WebhookCoalescer
  batcher?: WebhookBatcher
  nowMs?: () => number
  toleranceSec?: number
  knownPlatforms?: readonly string[]
}

export interface HermesWebhookResult {
  status: number
  body: Record<string, unknown>
  code?: string
}

function webhookError(status: number, code: string, error: string): HermesWebhookResult {
  return { status, body: { ok: false, code, error }, code }
}

export async function handleHermesWebhook(
  rawBody: string,
  headers: Record<string, string>,
  deps: HermesWebhookDeps,
): Promise<HermesWebhookResult> {
  const nowMs = (deps.nowMs ?? (() => Date.now()))()
  const nowSec = Math.floor(nowMs / 1000)
  const routeName = headers["x-hermes-webhook-route"] ?? headers["x-webhook-route"]
  const routePath = headers["x-hermes-webhook-path"]
  const route = deps.routes.find((r) => (routeName !== undefined && r.name === routeName) || (routePath !== undefined && r.path === routePath))
  if (route === undefined) {
    return webhookError(404, "webhook_route_not_found", "webhook_route_not_found: no webhook route matches this delivery")
  }
  const maxBytes = route.maxBodyBytes ?? WEBHOOK_MAX_BODY_BYTES
  if (Buffer.byteLength(rawBody, "utf8") > maxBytes) {
    return webhookError(413, "webhook_body_too_large", `webhook_body_too_large: body exceeds the ${maxBytes}-byte cap`)
  }
  const secret = deps.getRouteSecret?.(route)
  if (secret === undefined || secret === null || secret === "") {
    return webhookError(503, "webhook_secret_missing", `webhook_secret_missing: route '${route.name}' secret ref '${route.secretRefName ?? "unset"}' is not configured`)
  }
  const signature = headers["x-hub-signature-256"] ?? headers["x-webhook-signature"] ?? headers["x-signature"]
  const timestampHeader = headers["x-webhook-timestamp"] ?? headers["x-hermes-timestamp"]
  const timestampSec = timestampHeader !== undefined ? Number(timestampHeader) : undefined
  const verdict = verifyWebhookSignature({
    secret,
    rawBody,
    signature,
    timestampSec,
    nowSec,
    toleranceSec: deps.toleranceSec,
  })
  if (!verdict.ok) return webhookError(401, verdict.code, verdict.error)

  let payload: unknown
  try {
    payload = JSON.parse(rawBody) as unknown
  } catch {
    return webhookError(400, "webhook_bad_json", "webhook_bad_json: request body is not valid JSON")
  }

  // Events filter (H01) before any effect.
  const eventName = headers["x-github-event"] ?? headers["x-gitlab-event"] ?? headers["x-event-type"]
  if (route.events !== undefined && eventName !== undefined && !route.events.includes(eventName)) {
    return webhookError(202, "webhook_event_filtered", `webhook_event_filtered: event '${eventName}' is not subscribed on route '${route.name}'`)
  }
  if (!webhookFiltersPass(payload, route.filters)) {
    return webhookError(202, "webhook_filter_mismatch", "webhook_filter_mismatch: payload filters did not pass")
  }

  const deliveryId = headers["x-github-delivery"] ?? headers["x-webhook-delivery-id"] ?? headers["x-delivery-id"]
  if (deliveryId !== undefined) {
    let seen: boolean
    try {
      seen = await deps.receipts.has(deliveryId)
    } catch {
      return webhookError(503, "webhook_ledger_unavailable", "webhook_ledger_unavailable: replay ledger unreadable; failing closed instead of re-running an accepted delivery")
    }
    if (seen) return webhookError(200, "webhook_duplicate_delivery", "webhook_duplicate_delivery: this delivery id was already accepted")
  }

  // Receipt BEFORE the effect dispatches (H06).
  if (deliveryId !== undefined) {
    try {
      await deps.receipts.record({
        deliveryId,
        routeName: route.name,
        routeDigest: webhookRouteDigest(route),
        receivedAtMs: nowMs,
        dispatched: false,
      })
    } catch {
      return webhookError(503, "webhook_ledger_unavailable", "webhook_ledger_unavailable: replay ledger unreadable; failing closed instead of re-running an accepted delivery")
    }
  }

  const template = route.template ?? ""
  const prompt = template !== "" ? renderWebhookTemplate(template, payload) : rawBody

  // Coalesce (H04): agent routes only; latest wins, fresh delivery ids.
  if (route.coalesce !== undefined && deps.coalescer !== undefined) {
    const keyValue = lookupPath(payload, route.coalesce.keyPath)
    const key = `${route.name}:${typeof keyValue === "string" || typeof keyValue === "number" ? String(keyValue) : "default"}`
    const outcome = deps.coalescer.ingest(key, deliveryId ?? `anon-${nowMs}`, prompt, nowMs)
    return { status: 202, body: { ok: true, code: "webhook_coalesced", route: route.name, superseded: outcome.supersededDeliveryId }, code: "webhook_coalesced" }
  }

  // Batch (H05): cron_job routes only; every event kept.
  if (route.batch !== undefined && deps.batcher !== undefined) {
    deps.batcher.add(deliveryId ?? `anon-${nowMs}`, prompt, nowMs)
    return { status: 202, body: { ok: true, code: "webhook_batched", route: route.name, batch_size: deps.batcher.size() }, code: "webhook_batched" }
  }

  const dispatch = route.mode === "cron_job" ? deps.fireCronJob : route.mode === "agent" ? deps.runAgent : deps.deliver
  if (dispatch === undefined) {
    const depName = route.mode === "cron_job" ? "fireCronJob" : route.mode === "agent" ? "runAgent" : "deliver"
    return { status: 503, body: { ok: false, code: "webhook_dep_missing", error: `webhook_dep_missing: route mode '${route.mode}' requires dep '${depName}'`, missingDep: depName }, code: "webhook_dep_missing" }
  }
  if (route.deliverTarget !== undefined && route.mode !== "cron_job") {
    if (!isKnownDeliverPlatform(route.deliverTarget, deps.knownPlatforms ?? [])) {
      return webhookError(400, "webhook_unknown_deliver_target", `webhook_unknown_deliver_target: '${route.deliverTarget}' is not a known platform target`)
    }
  }
  const sent = await dispatch({ route, prompt, payload })
  if (!sent.ok) return webhookError(502, "webhook_dispatch_failed", sent.error ?? "webhook_dispatch_failed: downstream dispatch refused")
  return { status: 200, body: { ok: true, route: route.name, mode: route.mode, mirrored_to_session: route.mirrorToSession ?? null } }
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesWebhooksService {
  handle: typeof handleHermesWebhook
  verifySignature: typeof verifyWebhookSignature
  receipts: InMemoryWebhookReceiptStore
}

export function createHermesWebhooksFeature(deps: HermesWebhookDeps & { routes?: readonly HermesWebhookRoute[] } = { routes: [], receipts: new InMemoryWebhookReceiptStore() }): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-webhooks",
    apiVersion: 1,
    provides: ["hermes-webhooks"],
    configSchema: { parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}) },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service: HermesWebhooksService = {
        handle: (rawBody, headers) => handleHermesWebhook(rawBody, headers, deps),
        verifySignature: verifyWebhookSignature,
        receipts: deps.receipts instanceof InMemoryWebhookReceiptStore ? deps.receipts : new InMemoryWebhookReceiptStore(),
      }
      ctx.services.set("hermes-webhooks", service)
      ctx.log("hermes-webhooks ready", { routes: deps.routes.length })
      return {}
    },
  })
}
