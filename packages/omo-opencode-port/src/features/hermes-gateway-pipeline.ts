// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: hermes-agent gateway/run_inbound*.py (ingress
// admission, busy-text debounce), gateway/authz_mixin.py (central
// authorization: <PLATFORM>_ALLOWED_USERS / ALLOW_ALL env semantics,
// wildcard, alias expansion), gateway/platforms/access_policy_mixin.py
// (DM/group policy open|allowlist|disabled|pairing), gateway/pairing.py
// (8-char one-time codes, OWASP/NIST SP 800-63-4 bounds),
// gateway/bot_loop_guard.py (sliding window + chain rules),
// gateway/chat_mute.py (per-chat mute judged by arrival time),
// gateway/session_identity.py (routing identity + session key),
// gateway/run_busy.py + session_queue_* (busy/queue admission),
// gateway/delivery_ledger.py (pending/attempting/delivered/failed),
// gateway/dead_targets.py (whole-chat dead registry),
// gateway/stream_consumer*.py (incremental stream rendering),
// gateway/outbound/send.py (cron deliverer seam: satisfies the W7
// deliverCronResult dep shape in hermes-cron-engine.ts).
// W8 rows H522-H536, H597-H605 edges. All stages are real functions over
// injected deps: turn runner, deliverer, stores, clock. No timers, no
// network in this module.

import { randomBytes } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesCronDeliveryDep, HermesCronDeliveryInput } from "./hermes-cron-engine.ts"
import {
  buildGatewaySessionKey,
  GatewayMessageDeduplicator,
  isSelfEcho,
  redactGatewayEgress,
  resolveRoutingIdentity,
  type GatewayDeliveryResult,
  type NormalizedInbound,
  type NormalizedOutbound,
} from "./hermes-gateway-core.ts"
import type { HermesStateHandle } from "./hermes-state-db.ts"

// ---------------------------------------------------------------------------
// Injected ports
// ---------------------------------------------------------------------------

export interface GatewayDedupeStore {
  has(key: string): Promise<boolean> | boolean
  add(key: string, atMs: number): Promise<void> | void
}

export function createInMemoryDedupeStore(): GatewayDedupeStore {
  const seen = new Map<string, number>()
  return {
    has(key: string): boolean {
      return seen.has(key)
    },
    add(key: string, atMs: number): void {
      seen.set(key, atMs)
    },
  }
}

/** Persistent dedupe over the W3 gateway_routing table (scope gateway-dedupe). */
export function stateDbDedupeStore(handle: HermesStateHandle): GatewayDedupeStore {
  return {
    async has(key: string): Promise<boolean> {
      return (await handle.getGatewayRouting("gateway-dedupe", key)) !== null
    },
    async add(key: string, atMs: number): Promise<void> {
      handle.setGatewayRouting({ scope: "gateway-dedupe", sessionKey: key, entryJson: JSON.stringify({ seenAtMs: atMs }) })
    },
  }
}

export interface GatewayKvStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  list(prefix: string): Promise<string[]>
}

export function createInMemoryKvStore(): GatewayKvStore {
  const rows = new Map<string, unknown>()
  return {
    async get(key: string): Promise<unknown> {
      return rows.get(key)
    },
    async set(key: string, value: unknown): Promise<void> {
      rows.set(key, value)
    },
    async delete(key: string): Promise<void> {
      rows.delete(key)
    },
    async list(prefix: string): Promise<string[]> {
      return [...rows.keys()].filter((k) => k.startsWith(prefix))
    },
  }
}

export interface GatewayPipelineTurnInput {
  sessionKey: string
  event: NormalizedInbound
  signal: AbortSignal
}

export interface GatewayPipelineTurnOutput {
  text: string
  failed?: boolean
}

export type GatewayTurnRunner = (input: GatewayPipelineTurnInput) => Promise<GatewayPipelineTurnOutput>

export interface GatewayPipelineDeps {
  dedupe?: GatewayDedupeStore
  dedupeInMemory?: GatewayMessageDeduplicator
  kv?: GatewayKvStore
  config?: GatewayAuthorizationConfig
  runTurn?: GatewayTurnRunner
  deliver?: (outbound: NormalizedOutbound) => Promise<GatewayDeliveryResult>
  prepareMedia?: (event: NormalizedInbound) => Promise<NormalizedInbound>
  pairing?: PairingService
  ledger?: DeliveryLedger
  deadTargets?: DeadTargetRegistry
  mutes?: ChatMuteStore
  botGuard?: BotLoopGuard
  selfUserIds?: readonly string[]
  /** Dedup keys per platform from the adapter def (platforms module). */
  dedupeKeyFor?: (event: NormalizedInbound) => string
  nowMs?: () => number
  warn?: (message: string, meta?: Record<string, unknown>) => void
}

// ---------------------------------------------------------------------------
// Central authorization + adapter policy (M03/M04), pairing (M05)
// ---------------------------------------------------------------------------

export type GatewayAccessPolicy = "open" | "allowlist" | "disabled" | "pairing"

export interface GatewayPlatformAuthorization {
  allowedUsers?: readonly string[]
  groupAllowedUsers?: readonly string[]
  allowAllUsers?: boolean
  groupAllowAllUsers?: boolean
  dmPolicy?: GatewayAccessPolicy
  groupPolicy?: GatewayAccessPolicy
  allowBots?: boolean
}

export interface GatewayAuthorizationConfig {
  profile: string
  globalAllowAll?: boolean
  platforms: Partial<Record<string, GatewayPlatformAuthorization>>
  /** Per-platform profiles whose pairing codes suppress allowlist pairing (M05 flag). */
  pairingSuppressPlatforms?: readonly string[]
}

export type AuthorizationVerdict =
  | { admitted: true; via: "allowlist" | "allow_all" | "dm_policy_open" | "pairing_intake" }
  | { admitted: false; code: "unauthorized_dm" | "unauthorized_group" | "blank_principal" | "group_policy_closed" | "dm_policy_disabled"; pairingEligible: boolean }

/** Coerce an allowlist value: array, JSON-list literal, comma list, or "*" wildcard. */
export function coerceAllowSet(value: unknown): Set<string> {
  const out = new Set<string>()
  const add = (raw: string): void => {
    const trimmed = raw.trim()
    if (trimmed !== "") out.add(trimmed)
  }
  if (Array.isArray(value)) {
    for (const item of value) if (typeof item === "string") add(item)
    return out
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (Array.isArray(parsed)) {
          for (const item of parsed) if (typeof item === "string") add(item)
          return out
        }
      } catch {
        // fall through to comma splitting
      }
    }
    for (const part of trimmed.split(",")) add(part)
  }
  return out
}

const WILDCARD = "*"

function allowSetAdmits(allowed: ReadonlySet<string>, principal: string): boolean {
  return allowed.has(WILDCARD) || allowed.has(principal)
}

/**
 * Central gate (M03) composed with the adapter policy mixin (M04):
 * blank principal never admitted; group closed policies never forward at
 * intake; pairing policy admits at intake for the handshake only.
 */
export function authorizeGatewayEvent(
  event: NormalizedInbound,
  config: GatewayAuthorizationConfig,
): AuthorizationVerdict {
  const principal = typeof event.userId === "string" ? event.userId.trim() : ""
  if (principal === "") return { admitted: false, code: "blank_principal", pairingEligible: false }
  const platform = String(event.platform)
  const cfg = config.platforms[platform] ?? {}
  const isGroupLike = event.chatType === "group" || event.chatType === "channel"
  if (isGroupLike) {
    const policy = cfg.groupPolicy ?? "allowlist"
    if (policy === "disabled") return { admitted: false, code: "group_policy_closed", pairingEligible: false }
    if (policy === "pairing") return { admitted: false, code: "group_policy_closed", pairingEligible: false }
    if (policy === "open") {
      if (cfg.groupAllowAllUsers === true || config.globalAllowAll === true) return { admitted: true, via: "dm_policy_open" }
      return { admitted: false, code: "unauthorized_group", pairingEligible: false }
    }
    const allowed = coerceAllowSet(cfg.groupAllowedUsers ?? cfg.allowedUsers)
    if (allowSetAdmits(allowed, principal)) return { admitted: true, via: "allowlist" }
    return { admitted: false, code: "unauthorized_group", pairingEligible: false }
  }
  const policy = cfg.dmPolicy ?? (cfg.allowAllUsers === true || config.globalAllowAll === true ? "open" : "allowlist")
  if (policy === "disabled") return { admitted: false, code: "dm_policy_disabled", pairingEligible: false }
  if (policy === "open") return { admitted: true, via: "dm_policy_open" }
  const allowed = coerceAllowSet(cfg.allowedUsers)
  if (allowSetAdmits(allowed, principal)) return { admitted: true, via: "allowlist" }
  if (policy === "pairing") return { admitted: true, via: "pairing_intake" }
  const pairingEligible = !(config.pairingSuppressPlatforms ?? []).includes(platform)
  return { admitted: false, code: "unauthorized_dm", pairingEligible }
}

/** Buzz npub -> hex decoding so an operator-listed npub matches hex inbound pubkeys (M03). */
export function npubToHex(npub: string): string | null {
  const trimmed = npub.trim()
  if (!trimmed.startsWith("npub1") || trimmed.length !== 63) return null
  const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
  const values = new Map([...alphabet].map((ch, i) => [ch, i]))
  const body = trimmed.slice(5).split("").map((ch) => values.get(ch))
  if (body.some((v) => v === undefined)) return null
  const bits: number[] = []
  let acc = 0
  let nbits = 0
  for (const v of body as number[]) {
    acc = (acc << 5) | v
    nbits += 5
    while (nbits >= 8) {
      nbits -= 8
      bits.push((acc >>> nbits) & 0xff)
    }
  }
  const bytes = bits.slice(0, 32)
  if (bytes.length !== 32) return null
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("")
}

export function principalMatchesAllowlist(principal: string, allowed: ReadonlySet<string>): boolean {
  if (allowSetAdmits(allowed, principal)) return true
  const hex = npubToHex(principal)
  if (hex !== null && (allowed.has(hex) || allowed.has(`npub:${principal}`))) return true
  for (const entry of allowed) {
    if (npubToHex(entry) === hex && hex !== null) return true
  }
  return false
}

// Pairing (M05): 8-char unambiguous alphabet, 1h expiry, max 3 pending per
// platform, 1 request per user per 10min, lockout after 5 failed approvals.
// Codes are delivered to the requesting user in chat, never logged.
const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
export const PAIRING_CODE_LENGTH = 8
export const PAIRING_TTL_MS = 60 * 60 * 1000
export const PAIRING_MAX_PENDING_PER_PLATFORM = 3
export const PAIRING_REQUEST_MIN_INTERVAL_MS = 10 * 60 * 1000
export const PAIRING_MAX_FAILED_APPROVALS = 5

export interface PairingRecord {
  code: string
  platform: string
  userId: string
  createdAtMs: number
  expiresAtMs: number
}

export class PairingService {
  private readonly records: PairingRecord[] = []
  private readonly lastRequestAt = new Map<string, number>()
  private readonly failures = new Map<string, number>()
  private readonly nowFn: () => number
  private readonly codeGen: () => string
  constructor(deps: { nowMs?: () => number; codeGen?: () => string } = {}) {
    this.nowFn = deps.nowMs ?? (() => Date.now())
    this.codeGen = deps.codeGen ?? (() => {
      const bytes = randomBytes(PAIRING_CODE_LENGTH)
      return [...bytes].map((b) => PAIRING_ALPHABET[b % PAIRING_ALPHABET.length]!).join("")
    })
  }
  private prune(nowMs: number): void {
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      if (this.records[i]!.expiresAtMs <= nowMs) this.records.splice(i, 1)
    }
  }
  /** Mint a code for an unknown DM user, or the exact refusal. The code goes to the user, never to logs. */
  requestCode(platform: string, userId: string): { ok: true; code: string; expiresAtMs: number } | { ok: false; code: string; error: string } {
    const nowMs = this.nowFn()
    this.prune(nowMs)
    const lockKey = `${platform}:${userId}`
    if ((this.failures.get(lockKey) ?? 0) >= PAIRING_MAX_FAILED_APPROVALS) {
      return { ok: false, code: "pairing_locked", error: "pairing_locked: too many failed approvals for this user; pairing is locked" }
    }
    const last = this.lastRequestAt.get(lockKey)
    if (last !== undefined && nowMs - last < PAIRING_REQUEST_MIN_INTERVAL_MS) {
      return { ok: false, code: "pairing_rate_limited", error: "pairing_rate_limited: one pairing request per user per 10 minutes" }
    }
    const pending = this.records.filter((r) => r.platform === platform).length
    if (pending >= PAIRING_MAX_PENDING_PER_PLATFORM) {
      return { ok: false, code: "pairing_pending_full", error: "pairing_pending_full: maximum pending pairing requests reached for this platform" }
    }
    const code = this.codeGen()
    const record: PairingRecord = { code, platform, userId, createdAtMs: nowMs, expiresAtMs: nowMs + PAIRING_TTL_MS }
    this.records.push(record)
    this.lastRequestAt.set(lockKey, nowMs)
    return { ok: true, code, expiresAtMs: record.expiresAtMs }
  }
  /** Owner approval: a wrong code counts toward lockout; expiry refuses. */
  approve(platform: string, userId: string, code: string): boolean {
    const nowMs = this.nowFn()
    this.prune(nowMs)
    const index = this.records.findIndex((r) => r.platform === platform && r.userId === userId && r.code === code.trim().toUpperCase())
    if (index === -1) {
      const lockKey = `${platform}:${userId}`
      this.failures.set(lockKey, (this.failures.get(lockKey) ?? 0) + 1)
      return false
    }
    this.records.splice(index, 1)
    this.failures.delete(`${platform}:${userId}`)
    return true
  }
  pendingCount(platform?: string): number {
    this.prune(this.nowFn())
    return platform === undefined ? this.records.length : this.records.filter((r) => r.platform === platform).length
  }
}

// ---------------------------------------------------------------------------
// Per-chat mute (M07) + bot loop guard (M06)
// ---------------------------------------------------------------------------

export class ChatMuteStore {
  private readonly kv: GatewayKvStore
  constructor(kv: GatewayKvStore) {
    this.kv = kv
  }
  private key(profile: string, platform: string, chatId: string): string {
    return profile === "" ? `mute:${platform}:${chatId}` : `mute:${profile}:${platform}:${chatId}`
  }
  async setMuted(profile: string, platform: string, chatId: string, muted: boolean, nowMs: number): Promise<void> {
    const key = this.key(profile, platform, chatId)
    if (muted) await this.kv.set(key, { mutedAtMs: nowMs })
    else await this.kv.delete(key)
  }
  /** Corrupt store reads as "nothing muted" (M07). */
  async isMuted(profile: string, platform: string, chatId: string): Promise<boolean> {
    try {
      const value = await this.kv.get(this.key(profile, platform, chatId))
      return value !== null && typeof value === "object" && typeof (value as Record<string, unknown>)["mutedAtMs"] === "number"
    } catch {
      return false
    }
  }
}

export interface BotLoopGuardConfig {
  maxEvents: number
  windowSeconds: number
  cooldownSeconds: number
  maxHops: number
}

/** Sliding-window bot loop guard + chain rules (M06). Clock injected. */
export class BotLoopGuard {
  private readonly events = new Map<string, number[]>()
  private readonly cooldownUntil = new Map<string, number>()
  constructor(
    private readonly config: BotLoopGuardConfig,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}
  /** Record a bot event; returns true when admitted. */
  admit(conversationKey: string): boolean {
    const nowMs = this.nowFn()
    const cooldown = this.cooldownUntil.get(conversationKey)
    if (cooldown !== undefined && cooldown > nowMs) return false
    const windowStart = nowMs - this.config.windowSeconds * 1000
    const list = (this.events.get(conversationKey) ?? []).filter((t) => t >= windowStart)
    list.push(nowMs)
    this.events.set(conversationKey, list)
    if (list.length > this.config.maxEvents) {
      this.cooldownUntil.set(conversationKey, nowMs + this.config.cooldownSeconds * 1000)
      return false
    }
    return true
  }
  /**
   * Chain rule: a human starts a chain; each bot reply is one hop capped by
   * maxHops; same-text bot repeat is one hop. Without a human start, refused.
   */
  chainAdmit(chain: { humanStarted: boolean; hops: number; sameTextRepeat: boolean }): boolean {
    if (!chain.humanStarted) return false
    const hops = chain.sameTextRepeat ? Math.max(1, chain.hops) : chain.hops + 1
    return hops <= this.config.maxHops
  }
}

// ---------------------------------------------------------------------------
// Delivery ledger + dead-target registry (M13/M14)
// ---------------------------------------------------------------------------

export type DeliveryObligationState = "pending" | "attempting" | "delivered" | "failed" | "abandoned"

export interface DeliveryObligation {
  id: string
  outbound: NormalizedOutbound
  state: DeliveryObligationState
  attempts: number
  maxAttempts: number
  createdAtMs: number
  recovered: boolean
  lastErrorKind?: string
}

export class DeliveryLedger {
  private readonly obligations = new Map<string, DeliveryObligation>()
  constructor(private readonly maxAttemptsDefault = 3) {}
  /** Record pending BEFORE any send (M13). Re-recording an id is a no-op. */
  recordPending(obligation: DeliveryObligation): DeliveryObligation {
    const existing = this.obligations.get(obligation.id)
    if (existing !== undefined) return existing
    const row = { ...obligation, state: "pending" as const, attempts: 0, maxAttempts: obligation.maxAttempts || this.maxAttemptsDefault }
    this.obligations.set(row.id, row)
    return row
  }
  markAttempting(id: string): DeliveryObligation | null {
    const row = this.obligations.get(id)
    if (row === undefined) return null
    row.state = "attempting"
    row.attempts += 1
    return row
  }
  markDelivered(id: string): void {
    const row = this.obligations.get(id)
    if (row !== undefined) row.state = "delivered"
  }
  markFailed(id: string, errorKind?: string): void {
    const row = this.obligations.get(id)
    if (row === undefined) return
    row.lastErrorKind = errorKind
    row.state = row.attempts >= row.maxAttempts ? "abandoned" : "failed"
  }
  /** Crash semantics: pending resends plainly, attempting resends with the recovered marker. */
  recoverOnRestart(): DeliveryObligation[] {
    const recovered: DeliveryObligation[] = []
    for (const row of this.obligations.values()) {
      if (row.state === "attempting") {
        row.recovered = true
        recovered.push(row)
      } else if (row.state === "pending" || row.state === "failed") {
        recovered.push(row)
      }
    }
    return recovered
  }
  pruneDelivered(): number {
    let pruned = 0
    for (const [id, row] of [...this.obligations.entries()]) {
      if (row.state === "delivered") {
        this.obligations.delete(id)
        pruned += 1
      }
    }
    return pruned
  }
  get(id: string): DeliveryObligation | null {
    return this.obligations.get(id) ?? null
  }
  list(): DeliveryObligation[] {
    return [...this.obligations.values()]
  }
}

const DEAD_WHOLE_CHAT_KINDS: ReadonlySet<string> = new Set(["forbidden", "chat_not_found"])

/** Whole-chat deaths only (M14); thread-level not_found self-heals and is never recorded. */
export function classifyDeadError(errorKind: string | undefined, scope: "chat" | "thread"): boolean {
  if (scope === "thread") return false
  return errorKind !== undefined && DEAD_WHOLE_CHAT_KINDS.has(errorKind)
}

export interface DeadTargetRecord {
  platform: string
  chatId: string
  recordedAtMs: number
  errorKind: string
}

export class DeadTargetRegistry {
  private readonly rows = new Map<string, DeadTargetRecord>()
  record(record: DeadTargetRecord): void {
    this.rows.set(`${record.platform}:${record.chatId}`, record)
  }
  isDead(platform: string, chatId: string): boolean {
    return this.rows.has(`${platform}:${chatId}`)
  }
  clear(platform: string, chatId: string): void {
    this.rows.delete(`${platform}:${chatId}`)
  }
  list(): DeadTargetRecord[] {
    return [...this.rows.values()]
  }
}

/**
 * Ledgered send: pending -> attempting -> delivered/failed. A dead whole-chat
 * target short-circuits into the registry (one attempt, no retry loop); a
 * thread-level not_found retries once without the thread anchor.
 */
export async function ledgeredSend(
  outbound: NormalizedOutbound,
  deps: {
    deliver: (outbound: NormalizedOutbound) => Promise<GatewayDeliveryResult>
    ledger: DeliveryLedger
    deadTargets: DeadTargetRegistry
    id: string
    nowMs?: () => number
  },
): Promise<GatewayDeliveryResult & { obligationId: string; deadTarget?: boolean }> {
  const nowMs = (deps.nowMs ?? (() => Date.now()))()
  const platform = String(outbound.platform)
  if (deps.deadTargets.isDead(platform, outbound.chatId)) {
    return { ok: false, errorKind: "chat_not_found", error: "chat_not_found: target is in the dead-target registry", obligationId: deps.id, deadTarget: true }
  }
  deps.ledger.recordPending({ id: deps.id, outbound, state: "pending", attempts: 0, maxAttempts: 0, createdAtMs: nowMs, recovered: false })
  deps.ledger.markAttempting(deps.id)
  const result = await deps.deliver(outbound)
  if (result.ok) {
    deps.ledger.markDelivered(deps.id)
    deps.deadTargets.clear(platform, outbound.chatId)
    return { ...result, obligationId: deps.id }
  }
  const scope = outbound.threadId ? "thread" : "chat"
  if (classifyDeadError(result.errorKind, scope)) {
    deps.deadTargets.record({ platform, chatId: outbound.chatId, recordedAtMs: nowMs, errorKind: result.errorKind! })
    deps.ledger.markFailed(deps.id, result.errorKind)
    return { ...result, obligationId: deps.id, deadTarget: true }
  }
  if (result.errorKind === "thread_not_found" && outbound.threadId !== undefined) {
    const retry = await deps.deliver({ ...outbound, threadId: undefined, replyToMessageId: undefined })
    if (retry.ok) {
      deps.ledger.markDelivered(deps.id)
      return { ...retry, obligationId: deps.id }
    }
    deps.ledger.markFailed(deps.id, retry.errorKind)
    return { ...retry, obligationId: deps.id }
  }
  deps.ledger.markFailed(deps.id, result.errorKind)
  return { ...result, obligationId: deps.id }
}

// ---------------------------------------------------------------------------
// Turn lane admission (M09): busy queueing per session key
// ---------------------------------------------------------------------------

export type TurnAdmission = { admitted: true } | { admitted: false; queued: true }

export class GatewayTurnLane {
  private readonly busy = new Set<string>()
  private readonly queues = new Map<string, NormalizedInbound[]>()
  constructor(private readonly maxQueueDepth = 8) {}
  /** Admit when idle; queue (bounded) when busy. Chained answers use the LAST queued message. */
  admit(sessionKey: string, event: NormalizedInbound): TurnAdmission {
    if (!this.busy.has(sessionKey)) {
      this.busy.add(sessionKey)
      return { admitted: true }
    }
    const queue = this.queues.get(sessionKey) ?? []
    if (queue.length < this.maxQueueDepth) queue.push(event)
    this.queues.set(sessionKey, queue)
    return { admitted: false, queued: true }
  }
  isBusy(sessionKey: string): boolean {
    return this.busy.has(sessionKey)
  }
  /** Release the lane; returns the next queued event (last one wins for chains, M09). */
  release(sessionKey: string): NormalizedInbound | null {
    const queue = this.queues.get(sessionKey) ?? []
    const next = queue.pop() ?? null
    if (next === null) {
      this.busy.delete(sessionKey)
      this.queues.delete(sessionKey)
      return null
    }
    this.queues.set(sessionKey, queue)
    return next
  }
  queuedCount(sessionKey: string): number {
    return (this.queues.get(sessionKey) ?? []).length
  }
}

// ---------------------------------------------------------------------------
// Streamed delivery rendering (M15): think-block redaction + ceilings
// ---------------------------------------------------------------------------

export interface StreamRenderOp {
  kind: "edit" | "draft"
  text: string
  finalize: boolean
}

export class GatewayStreamRenderer {
  private buffer = ""
  constructor(private readonly ceilingChars = 4000) {}
  feed(chunk: string, finalize: boolean): StreamRenderOp[] {
    this.buffer += chunk
    const redacted = this.buffer.replace(/<think>[\s\S]*?<\/think>/g, "")
    const text = redactGatewayEgress(redacted.slice(0, this.ceilingChars))
    return [{ kind: "edit", text, finalize }]
  }
  reset(): void {
    this.buffer = ""
  }
}

// ---------------------------------------------------------------------------
// Slash commands: parse + mute pierce (M07/C07 edges owned by relay-bots execute)
// ---------------------------------------------------------------------------

export function parseGatewaySlashCommand(text: string): { name: string; args: string } | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith("/")) return null
  const space = trimmed.indexOf(" ")
  if (space === -1) return { name: trimmed.slice(1).toLowerCase(), args: "" }
  return { name: trimmed.slice(1, space).toLowerCase(), args: trimmed.slice(space + 1).trim() }
}

// ---------------------------------------------------------------------------
// Pipeline orchestration (M01-M15)
// ---------------------------------------------------------------------------

export type GatewayPipelineOutcome =
  | { kind: "turn"; sessionKey: string; reply: string; delivered: boolean }
  | { kind: "dropped"; reason: string; code: string }
  /** Pairing codes travel only in the chat delivery to the user, never in this outcome (never logged). */
  | { kind: "pairing"; issued: boolean; error?: string }
  | { kind: "queued"; sessionKey: string }
  | { kind: "delivery_failed"; sessionKey: string; errorKind?: string }

let obligationSeq = 0

export async function processGatewayInbound(
  event: NormalizedInbound,
  deps: GatewayPipelineDeps & { config: GatewayAuthorizationConfig },
): Promise<GatewayPipelineOutcome> {
  const nowMs = (deps.nowMs ?? (() => Date.now()))()
  const warn = deps.warn ?? (() => undefined)
  const platform = String(event.platform)

  // Self/echo filter (G09) before anything else.
  if (isSelfEcho(event, deps.selfUserIds ?? [])) return { kind: "dropped", reason: "self_echo", code: "self_echo_filtered" }

  // Dedupe (M02): persistent store first, in-memory guard second.
  const dedupeKey = deps.dedupeKeyFor ? deps.dedupeKeyFor(event) : `${platform}:${event.platformMessageId}`
  const persistent = deps.dedupe
  if (persistent !== undefined && (await persistent.has(dedupeKey))) {
    return { kind: "dropped", reason: "redelivery", code: "duplicate_dropped" }
  }
  if (deps.dedupeInMemory?.check(dedupeKey) === true) {
    return { kind: "dropped", reason: "redelivery", code: "duplicate_dropped" }
  }
  if (persistent !== undefined) await persistent.add(dedupeKey, nowMs)

  // Mute (M07): judged by arrival time; slash commands pierce the mute.
  const slash = parseGatewaySlashCommand(event.text)
  const mutes = deps.mutes
  if (mutes !== undefined && slash === null && (await mutes.isMuted(deps.config.profile, platform, event.chatId))) {
    return { kind: "dropped", reason: "muted", code: "chat_muted" }
  }

  // Authorization (M03/M04) + pairing (M05). Unauthorized DM gets pairing, never a turn.
  const verdict = authorizeGatewayEvent(event, deps.config)
  if (!verdict.admitted) {
    if (verdict.code === "unauthorized_dm" && verdict.pairingEligible) {
      const pairing = deps.pairing ?? new PairingService({ nowMs: deps.nowMs })
      const issued = pairing.requestCode(platform, event.userId)
      if (issued.ok) {
        if (deps.deliver !== undefined) {
          await deps.deliver({
            platform: event.platform,
            chatId: event.chatId,
            threadId: event.threadId,
            text: `Pairing code: ${issued.code}. An owner must approve it within 1 hour.`,
          })
        }
        return { kind: "pairing", issued: true }
      }
      return { kind: "pairing", issued: false, error: issued.error }
    }
    return { kind: "dropped", reason: verdict.code, code: verdict.code }
  }

  // Session binding (M08/C01): identity triple must agree; key grammar from W3.
  const identity = resolveRoutingIdentity({
    transportProfile: deps.config.profile,
    authorizationHome: deps.config.profile,
    turnHome: deps.config.profile,
  })
  if (!identity.ok) return { kind: "dropped", reason: identity.code, code: identity.code }
  const sessionKey = buildGatewaySessionKey(deps.config.profile, [
    platform,
    event.chatType,
    event.chatId,
    ...(event.threadId ? [event.threadId] : []),
    event.userId,
  ])

  // Media prep (M10) before the turn.
  const prepared = deps.prepareMedia !== undefined ? await deps.prepareMedia(event) : event

  if (deps.runTurn === undefined) {
    warn("gateway pipeline turn refused: runTurn dep missing", { platform })
    return { kind: "dropped", reason: "run_turn_missing", code: "gateway_run_turn_missing" }
  }
  const controller = new AbortController()
  const output = await deps.runTurn({ sessionKey, event: prepared, signal: controller.signal })
  const replyText = redactGatewayEgress(output.text ?? "")
  if (deps.deliver === undefined || replyText.trim() === "" || replyText.trim() === ".") {
    return { kind: "turn", sessionKey, reply: replyText, delivered: false }
  }
  const ledger = deps.ledger ?? new DeliveryLedger()
  const deadTargets = deps.deadTargets ?? new DeadTargetRegistry()
  obligationSeq += 1
  const sent = await ledgeredSend(
    { platform: event.platform, chatId: event.chatId, threadId: event.threadId, text: replyText, replyToMessageId: event.platformMessageId },
    { deliver: deps.deliver, ledger, deadTargets, id: `gw-${nowMs}-${obligationSeq}`, nowMs: deps.nowMs },
  )
  if (!sent.ok) return { kind: "delivery_failed", sessionKey, errorKind: sent.errorKind }
  return { kind: "turn", sessionKey, reply: replyText, delivered: true }
}

/**
 * Cron deliverer satisfying the W7 deliverCronResult dep shape (G24/G26):
 * routes each cron target through the ledgered gateway send.
 */
export function createGatewayCronDeliverer(deps: {
  deliver: (outbound: NormalizedOutbound) => Promise<GatewayDeliveryResult>
  ledger?: DeliveryLedger
  deadTargets?: DeadTargetRegistry
  nowMs?: () => number
}): HermesCronDeliveryDep {
  const ledger = deps.ledger ?? new DeliveryLedger()
  const deadTargets = deps.deadTargets ?? new DeadTargetRegistry()
  return async (input: HermesCronDeliveryInput) => {
    for (const target of input.targets) {
      const platform = target.platform ?? ""
      const chatId = target.chat_id ?? target.thread_id ?? ""
      if (chatId === "") return { ok: false, error: `cron delivery target for platform '${platform}' has no chat id` }
      const sent = await ledgeredSend(
        { platform, chatId, text: input.output },
        { deliver: deps.deliver, ledger, deadTargets, id: `cron-${input.executionId}-${platform}-${chatId}`, nowMs: deps.nowMs },
      )
      if (!sent.ok) return { ok: false, error: sent.error ?? `cron delivery failed for platform '${platform}'` }
    }
    return { ok: true }
  }
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesGatewayPipelineService {
  processInbound: (
    event: NormalizedInbound,
    deps: GatewayPipelineDeps & { config: GatewayAuthorizationConfig },
  ) => Promise<GatewayPipelineOutcome>
  authorize: typeof authorizeGatewayEvent
  pairing: PairingService
  ledger: DeliveryLedger
  deadTargets: DeadTargetRegistry
  lane: GatewayTurnLane
  mutes: ChatMuteStore
  botGuard: BotLoopGuard
  createCronDeliverer: typeof createGatewayCronDeliverer
}

export function createHermesGatewayPipelineFeature(): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-gateway-pipeline",
    apiVersion: 1,
    provides: ["hermes-gateway-pipeline"],
    configSchema: { parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}) },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const kv = createInMemoryKvStore()
      const service: HermesGatewayPipelineService = {
        processInbound: processGatewayInbound,
        authorize: authorizeGatewayEvent,
        pairing: new PairingService(),
        ledger: new DeliveryLedger(),
        deadTargets: new DeadTargetRegistry(),
        lane: new GatewayTurnLane(),
        mutes: new ChatMuteStore(kv),
        botGuard: new BotLoopGuard({ maxEvents: 10, windowSeconds: 60, cooldownSeconds: 300, maxHops: 3 }),
        createCronDeliverer: createGatewayCronDeliverer,
      }
      ctx.services.set("hermes-gateway-pipeline", service)
      ctx.log("hermes-gateway-pipeline ready", {})
      return {}
    },
  })
}
