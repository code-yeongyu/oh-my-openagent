// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: hermes-agent gateway/relay/ (connector relay:
// adapter.py CapabilityDescriptor handshake + connection-generation
// guard, transport.py/ws_transport.py outbound-dialed wire,
// auth.py RelayCredentialsMissing, inbound_admission.py +
// admitted_authors.py, egress.py receipt mapping, obligation_replay.py;
// EXPERIMENTAL upstream), bots/relay.py + tools/bot_relay.py (Bot Mode
// file plumbing: roster.json sync, outbox/ drain, replies/ wake; fail
// fast EnvelopeRefusedError when the target is offline),
// bots/dm_delivery.py + dm_chain.py + dm_outcome.py + failure_reasons.py
// (chain gate, one outcome sentence, typed failure codes),
// bots/desktop/ (lease/placement/resources shapes),
// bots/live_delivery.py + gateway/platforms/api_server_bot_chat.py
// (canonical Bot Chat: authority FIFO is the only writer),
// gateway/session_bot*.py (session-bot state machine),
// gateway/channel_directory.py (C03), gateway/handoff_target.py (C05),
// gateway/control_dispatch.py + control_resolve.py (C06 verb envelope),
// gateway/slash_commands*.py + slash_access.py (C07 admin/user split),
// gateway/owner_identity.py (C08 same_owner), gateway/restart_loop_guard.py
// (C09 update-id watermark), gateway/platforms/webhook_targets.py
// (H939 left-core qqbot saved-route name).
// W8 rows H597-H615 (S5-C01..C09, S5-B01..B10) + H939 (U37).
// W5 backing: createMessageAgentDeps returns the exact
// hermes-tools-a2a.ts roster/dispatch dep shapes under the relay
// service keys; the canonical Bot Chat proof feeds the W5 gate.

import { randomBytes } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesMessageAgentDispatch, HermesMessageAgentRoster } from "./hermes-tools-a2a.ts"
import {
  HERMES_MESSAGE_AGENT_DISPATCH_KEY,
  HERMES_MESSAGE_AGENT_ROSTER_KEY,
} from "./hermes-platforms.ts"
import {
  ChatMuteStore,
  parseGatewaySlashCommand,
  type GatewayKvStore,
} from "./hermes-gateway-pipeline.ts"
import {
  sessionKeyProfile,
  GATEWAY_PLATFORM_IDS,
  isLeftCorePlatformName,
  type GatewayPlatformId,
  type NormalizedInbound,
} from "./hermes-gateway-core.ts"

// ---------------------------------------------------------------------------
// Connector relay (B01-B04): descriptor handshake, generation guard, egress
// ---------------------------------------------------------------------------

export interface RelayCapabilityDescriptor {
  frontedPlatform: string
  capabilities: readonly string[]
}

export interface RelayEgressReceipt {
  ok: boolean
  retryable: boolean
  retryAfterSeconds?: number
  error?: string
}

export interface RelayTransport {
  transportName: string
  connect(handlers: { onInbound: (payload: unknown, generation: number) => void }): Promise<void>
  send(payload: unknown): Promise<RelayEgressReceipt>
  disconnect(): Promise<void>
}

export class RelayStaleGeneration extends Error {
  readonly code = "relay_stale_generation"
  constructor(generation: number, liveGeneration: number) {
    super(`relay_stale_generation: dispatch closed over generation ${generation}, live generation is ${liveGeneration}`)
    this.name = "RelayStaleGeneration"
  }
}

export class RelayCredentialsMissing extends Error {
  readonly code = "RelayCredentialsMissing"
  constructor() {
    super("RelayCredentialsMissing: per-gateway connector credentials are required before the relay connects")
    this.name = "RelayCredentialsMissing"
  }
}

export interface RelayAdapterDeps {
  transport: RelayTransport
  credentials?: { present: boolean }
  admittedAuthors?: ReadonlySet<string>
  onInbound?: (event: NormalizedInbound) => void | Promise<void>
}

/**
 * Connector relay adapter (B01): the gateway dials OUT through the
 * injected transport; descriptor gates advertised capabilities;
 * dispatch closures capture the connection generation so a stale
 * generation refuses instead of injecting into a rebuilt session.
 */
export class HermesRelayAdapter {
  private generation = 0
  private descriptor: RelayCapabilityDescriptor | null = null
  private readonly admittedAuthors: ReadonlySet<string>
  constructor(private readonly deps: RelayAdapterDeps) {
    this.admittedAuthors = deps.admittedAuthors ?? new Set()
  }
  async handshake(descriptor: RelayCapabilityDescriptor): Promise<void> {
    if (this.deps.credentials === undefined || !this.deps.credentials.present) throw new RelayCredentialsMissing()
    this.descriptor = descriptor
    this.generation += 1
    const generation = this.generation
    await this.deps.transport.connect({
      onInbound: (payload, seenGeneration) => {
        if (seenGeneration !== generation) throw new RelayStaleGeneration(seenGeneration, generation)
        void this.dispatchInbound(payload)
      },
    })
  }
  /** Generation guard: returns the refusal code instead of throwing at call sites. */
  guardGeneration(seenGeneration: number): string | null {
    return seenGeneration === this.generation ? null : new RelayStaleGeneration(seenGeneration, this.generation).code
  }
  private async dispatchInbound(payload: unknown): Promise<void> {
    const event = payload as NormalizedInbound
    const author = typeof event?.userId === "string" ? event.userId : ""
    if (this.admittedAuthors.size > 0 && !this.admittedAuthors.has(author)) return
    await this.deps.onInbound?.(event)
  }
  /** Egress receipt mapping (B04): retryable iff retry_after is set. */
  async send(payload: unknown): Promise<RelayEgressReceipt> {
    if (this.descriptor === null) {
      return { ok: false, retryable: false, error: "relay_not_handshaken: no capability descriptor was presented" }
    }
    const receipt = await this.deps.transport.send(payload)
    return { ok: receipt.ok, retryable: receipt.retryAfterSeconds !== undefined && receipt.retryAfterSeconds > 0, retryAfterSeconds: receipt.retryAfterSeconds, error: receipt.error }
  }
  advertisedCapabilities(): RelayCapabilityDescriptor | null {
    return this.descriptor
  }
  liveGeneration(): number {
    return this.generation
  }
}

/** Obligation replay across the relay seam, same ledger semantics as M13 (B04). */
export async function replayRelayObligations(
  obligations: readonly { id: string; state: string; payload: unknown }[],
  relay: HermesRelayAdapter,
): Promise<{ replayed: string[]; skipped: string[] }> {
  const replayed: string[] = []
  const skipped: string[] = []
  for (const obligation of obligations) {
    if (obligation.state === "delivered" || obligation.state === "abandoned") {
      skipped.push(obligation.id)
      continue
    }
    const receipt = await relay.send(obligation.payload)
    if (receipt.ok) replayed.push(obligation.id)
    else skipped.push(obligation.id)
  }
  return { replayed, skipped }
}

// ---------------------------------------------------------------------------
// Bot Mode file plumbing (B05/B06): roster, outbox, replies, chain gate
// ---------------------------------------------------------------------------

export interface BotRelayFileStore {
  readJson(path: string): Promise<unknown>
  writeJson(path: string, value: unknown): Promise<void>
  listDir(path: string): Promise<string[]>
}

export function createInMemoryBotRelayFileStore(): BotRelayFileStore {
  const files = new Map<string, unknown>()
  return {
    async readJson(path: string): Promise<unknown> {
      return files.get(path) ?? null
    },
    async writeJson(path: string, value: unknown): Promise<void> {
      files.set(path, value)
    },
    async listDir(path: string): Promise<string[]> {
      const prefix = path.endsWith("/") ? path : `${path}/`
      return [...files.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))
    },
  }
}

export interface BotRosterEntry {
  id: string
  profile?: string
  online: boolean
}

export type BotFailureReason =
  | "target_offline" | "target_not_in_roster" | "chain_closed" | "delivery_failed" | "unknown"

export function botOutcomeSentence(input: { delivered: boolean; reason?: BotFailureReason }): string {
  if (input.delivered) return "Your message was delivered."
  switch (input.reason) {
    case "target_offline": return "Your message was not delivered: the target is offline."
    case "target_not_in_roster": return "Your message was not delivered: the target is not in the roster."
    case "chain_closed": return "Your message was not delivered: the conversation chain is closed."
    case "delivery_failed": return "Your message was not delivered: delivery failed."
    default: return "Your message was not delivered."
  }
}

export class EnvelopeRefusedError extends Error {
  readonly code = "EnvelopeRefusedError"
  readonly reason: BotFailureReason = "target_offline"
  constructor(targetId: string) {
    super(`EnvelopeRefusedError: target '${targetId}' is definitively offline; refusing to queue a DM nobody drains`)
    this.name = "EnvelopeRefusedError"
  }
}

export interface BotRelayDeps {
  files: BotRelayFileStore
  root?: string
}

export class HermesBotRelay {
  private readonly root: string
  constructor(private readonly deps: BotRelayDeps) {
    this.root = deps.root ?? "bot_relay"
  }
  private path(parts: readonly string[]): string {
    return `${this.root}/${parts.join("/")}`
  }
  async syncRoster(entries: readonly BotRosterEntry[]): Promise<void> {
    await this.deps.files.writeJson(this.path(["roster.json"]), [...entries])
  }
  async roster(): Promise<BotRosterEntry[]> {
    const raw = await this.deps.files.readJson(this.path(["roster.json"]))
    if (!Array.isArray(raw)) return []
    return raw.filter((r): r is BotRosterEntry => r !== null && typeof r === "object") as BotRosterEntry[]
  }
  async isOnline(targetId: string): Promise<boolean> {
    const roster = await this.roster()
    return roster.some((e) => e.id === targetId && e.online)
  }
  /** Fail fast when definitively offline: never queue a DM nobody drains (B05). */
  async enqueueEnvelope(input: { targetId: string; message: string; attribution: string }): Promise<{ delivery_id: string }> {
    const roster = await this.roster()
    const entry = roster.find((e) => e.id === input.targetId)
    if (entry === undefined) throw new EnvelopeRefusedError(input.targetId)
    if (!entry.online) throw new EnvelopeRefusedError(input.targetId)
    const deliveryId = `dlv_${randomBytes(8).toString("hex")}`
    await this.deps.files.writeJson(this.path(["outbox", `${deliveryId}.json`]), {
      delivery_id: deliveryId,
      target: input.targetId,
      message: input.message,
      attribution: input.attribution,
      queued_at: Date.now(),
    })
    return { delivery_id: deliveryId }
  }
  async drainOutbox(): Promise<Array<Record<string, unknown>>> {
    const names = await this.deps.files.listDir(this.path(["outbox"]))
    const envelopes: Array<Record<string, unknown>> = []
    for (const name of names.sort()) {
      const raw = await this.deps.files.readJson(this.path(["outbox", name]))
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) envelopes.push(raw as Record<string, unknown>)
    }
    return envelopes
  }
  async recordReply(deliveryId: string, reply: unknown): Promise<void> {
    await this.deps.files.writeJson(this.path(["replies", `${deliveryId}.json`]), reply)
  }
  async readReply(deliveryId: string): Promise<unknown> {
    return this.deps.files.readJson(this.path(["replies", `${deliveryId}.json`]))
  }
}

/** Canonical identity resolution before send (B06 dm_chain). */
export function resolveDmChainTarget(targetId: string, roster: readonly BotRosterEntry[]): string | null {
  const entry = roster.find((e) => e.id === targetId || e.profile === targetId)
  return entry === undefined ? null : entry.id
}

// ---------------------------------------------------------------------------
// Canonical Bot Chat (B09) + W5 message_agent dep factory
// ---------------------------------------------------------------------------

export interface BotChatSessionProof {
  canonicalBotChat: true
  sessionID: string
  sessionKind: "bot-chat"
}

/** Canonical proof only for a bot's canonical Bot Chat session; anything else is null (fail-closed). */
export function botChatProofForSession(input: { sessionID: string; kind?: string; canonical?: boolean }): BotChatSessionProof | null {
  if (input.canonical === true || input.kind === "bot-chat" || input.kind === "bot_chat") {
    return { canonicalBotChat: true, sessionID: input.sessionID, sessionKind: "bot-chat" }
  }
  return null
}

export function createMessageAgentDeps(relay: HermesBotRelay): {
  roster: HermesMessageAgentRoster
  messageDispatch: HermesMessageAgentDispatch
} {
  return {
    roster: {
      async validate(targets: readonly string[]): Promise<readonly string[]> {
        const roster = await relay.roster()
        const valid: string[] = []
        for (const target of targets) {
          const resolved = resolveDmChainTarget(target, roster)
          if (resolved !== null) valid.push(resolved)
        }
        return valid
      },
      async invalid(targets: readonly string[]): Promise<readonly string[]> {
        const roster = await relay.roster()
        return targets.filter((t) => resolveDmChainTarget(t, roster) === null)
      },
    },
    messageDispatch: {
      async dispatch(input: { targets: readonly string[]; message: string; attribution: string }) {
        const roster = await relay.roster()
        let lastDeliveryId = ""
        for (const target of input.targets) {
          const resolved = resolveDmChainTarget(target, roster) ?? target
          try {
            const enqueued = await relay.enqueueEnvelope({ targetId: resolved, message: input.message, attribution: input.attribution })
            lastDeliveryId = enqueued.delivery_id
          } catch {
            return { queued: false, delivery_id: lastDeliveryId }
          }
        }
        return { queued: true, delivery_id: lastDeliveryId }
      },
    },
  }
}

// ---------------------------------------------------------------------------
// Session-bot state machine (B10)
// ---------------------------------------------------------------------------

export type BotSessionState = "idle" | "mailbox_pending" | "running" | "awaiting_outcome" | "done" | "cancelled"

export class BotSessionMachine {
  state: BotSessionState = "idle"
  private mailbox: string[] = []
  private outcomeText: string | null = null
  enqueue(message: string): void {
    this.mailbox.push(message)
    if (this.state === "idle") this.state = "mailbox_pending"
  }
  drainMailbox(): string[] {
    const drained = this.mailbox
    this.mailbox = []
    if (this.state === "mailbox_pending") this.state = "running"
    return drained
  }
  complete(outcome: string): void {
    this.outcomeText = outcome
    this.state = "awaiting_outcome"
  }
  ackOutcome(): string | null {
    const outcome = this.outcomeText
    this.outcomeText = null
    if (this.state === "awaiting_outcome") this.state = "done"
    return outcome
  }
  cancel(): void {
    this.state = "cancelled"
  }
}

// ---------------------------------------------------------------------------
// Bot Desktop shapes (B07): lease exclusivity, placement, resources
// ---------------------------------------------------------------------------

export interface BotDesktopLease {
  holder: string
  viewer: string | null
  acquiredAtMs: number
}

export class BotDesktopLeaseManager {
  private lease: BotDesktopLease | null = null
  /** Exactly one human viewer; a second acquisition refuses. */
  acquire(holder: string, viewer: string, nowMs: number): BotDesktopLease {
    if (this.lease !== null && this.lease.viewer !== null && this.lease.viewer !== viewer) {
      throw new Error("bot_desktop_lease_held: exactly one human viewer may hold the desktop lease")
    }
    this.lease = { holder, viewer, acquiredAtMs: nowMs }
    return this.lease
  }
  release(viewer: string): boolean {
    if (this.lease?.viewer !== viewer) return false
    this.lease = null
    return true
  }
  current(): BotDesktopLease | null {
    return this.lease
  }
}

export type BotDesktopPlacement = "host" | "backend"

export function decideBotDesktopPlacement(input: { insideBackend: boolean }): BotDesktopPlacement {
  return input.insideBackend ? "backend" : "host"
}

// ---------------------------------------------------------------------------
// Continuation (C01-C09): directory, standalone, handoff, control, slash,
// owner identity, restart watermark
// ---------------------------------------------------------------------------

export const NOT_EXPLICIT = "NOT_EXPLICIT" as const

export type TargetRefResolution =
  | { ok: true; platform: string; chatId: string; threadId?: string }
  | { ok: false; code: typeof NOT_EXPLICIT | "target_unresolved"; error: string }

/** Generic explicit target grammar: platform:chat[:thread] (C03). */
export function parseExplicitTargetRef(target: string): TargetRefResolution {
  const trimmed = target.trim()
  const parts = trimmed.split(":")
  if (parts.length < 2 || (GATEWAY_PLATFORM_IDS as readonly string[]).includes(parts[0]!) === false) {
    return { ok: false, code: NOT_EXPLICIT, error: `target '${target}' is not an explicit platform target; resolve through the channel directory` }
  }
  const platform = parts[0]!
  const chatId = parts[1]!
  const threadId = parts.length > 2 ? parts.slice(2).join(":") : undefined
  if (chatId === "") return { ok: false, code: "target_unresolved", error: `target_unresolved: explicit target '${target}' has no chat id` }
  return { ok: true, platform, chatId, threadId }
}

export class ChannelDirectory {
  private readonly entries = new Map<string, string>()
  constructor(
    private readonly kv: GatewayKvStore,
    private readonly profile: string,
  ) {}
  async refresh(crawl: () => Promise<Array<{ platform: string; name: string; id: string }>>): Promise<number> {
    const rows = await crawl()
    for (const row of rows) this.entries.set(`${this.profile}:${row.platform}:${row.name}`, row.id)
    await this.kv.set(`channel-directory:${this.profile}`, [...this.entries.entries()])
    return rows.length
  }
  async resolve(target: string): Promise<TargetRefResolution> {
    const explicit = parseExplicitTargetRef(target)
    if (explicit.ok) return explicit
    for (const platform of GATEWAY_PLATFORM_IDS) {
      const id = this.entries.get(`${this.profile}:${platform}:${target}`)
      if (id !== undefined) return { ok: true, platform, chatId: id }
    }
    return { ok: false, code: "target_unresolved", error: `target_unresolved: '${target}' is not in the channel directory and is not an explicit target` }
  }
}

/** Standalone sending (C04): exact Hermes refusal when no live sender exists. */
export function standaloneSendRefusal(platform: string): string {
  return `No live adapter for platform '${platform}'`
}

export async function sendStandalone(
  platform: string,
  deps: { standaloneSender?: (platform: string) => Promise<boolean> },
): Promise<{ ok: boolean; error?: string }> {
  if (deps.standaloneSender === undefined) return { ok: false, error: standaloneSendRefusal(platform) }
  const sent = await deps.standaloneSender(platform)
  return sent ? { ok: true } : { ok: false, error: standaloneSendRefusal(platform) }
}

export type HandoffVerdict =
  | { ok: true; platform: string; homeChannel: string }
  | { ok: false; code: "handoff_unknown_platform" | "handoff_not_enabled" | "handoff_no_home_channel"; error: string }

/** Handoff validated BEFORE the row is written (C05). */
export function validateHandoffTarget(input: {
  platform: string
  enabledPlatforms: readonly string[]
  homeChannels: Partial<Record<string, string>>
  frontedPlatforms?: readonly string[]
}): HandoffVerdict {
  const known = (GATEWAY_PLATFORM_IDS as readonly string[]).includes(input.platform)
  const fronted = (input.frontedPlatforms ?? []).includes(input.platform)
  if (!known && !fronted) {
    return { ok: false, code: "handoff_unknown_platform", error: `handoff_unknown_platform: '${input.platform}' is not a deliverable platform` }
  }
  if (!input.enabledPlatforms.includes(input.platform) && !fronted) {
    return { ok: false, code: "handoff_not_enabled", error: `handoff_not_enabled: '${input.platform}' is not enabled on this gateway` }
  }
  const home = input.homeChannels[input.platform]
  if (home === undefined || home === "") {
    return { ok: false, code: "handoff_no_home_channel", error: `handoff_no_home_channel: platform '${input.platform}' has no home channel` }
  }
  return { ok: true, platform: input.platform, homeChannel: home }
}

export interface ControlEnvelope {
  protocol: string
  verb: string
  id: string
  params?: Record<string, unknown>
}

export interface ControlResponse {
  id: string
  ok: boolean
  result?: unknown
  error?: string
}

/** Control-socket verb dispatch (C06): versioned envelope, resolve-profile carries no credential. */
export async function dispatchControlVerb(
  envelope: ControlEnvelope,
  handlers: Record<string, (params: Record<string, unknown>) => Promise<unknown> | unknown>,
): Promise<ControlResponse> {
  if (envelope.protocol !== "v1") {
    return { id: envelope.id, ok: false, error: `control_protocol_refused: unsupported protocol '${envelope.protocol}'` }
  }
  const handler = handlers[envelope.verb]
  if (handler === undefined) return { id: envelope.id, ok: false, error: `control_verb_unknown: '${envelope.verb}'` }
  try {
    const result = await handler(envelope.params ?? {})
    return { id: envelope.id, ok: true, result }
  } catch (error) {
    return { id: envelope.id, ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export interface SlashAccessConfig {
  isAdmin: boolean
  adminCommands: readonly string[]
  userAllowedCommands: readonly string[]
}

const SLASH_ALWAYS_ALLOWED = ["help", "status"] as const

/** Admin/user command split (C07): admin list = every command; user subset over the always-allowed floor. */
export function slashCommandAllowed(name: string, access: SlashAccessConfig): boolean {
  if ((SLASH_ALWAYS_ALLOWED as readonly string[]).includes(name)) return true
  if (access.adminCommands.length === 0) return true
  if (access.isAdmin) return access.adminCommands.includes(name)
  return access.userAllowedCommands.includes(name)
}

export async function handleGatewaySlashCommand(
  text: string,
  ctx: { profile: string; platform: string; chatId: string; access: SlashAccessConfig },
  deps: {
    mutes: ChatMuteStore
    setModel?: (model: string) => Promise<void> | void
    stopRun?: () => Promise<void> | void
    nowMs?: () => number
  },
): Promise<{ ok: boolean; code: string; reply?: string }> {
  const parsed = parseGatewaySlashCommand(text)
  if (parsed === null) return { ok: false, code: "not_a_slash_command" }
  if (!slashCommandAllowed(parsed.name, ctx.access)) {
    return { ok: false, code: "slash_command_forbidden", reply: `/${parsed.name} is not available to you.` }
  }
  const nowMs = (deps.nowMs ?? (() => Date.now()))()
  switch (parsed.name) {
    case "mute": {
      const currently = await deps.mutes.isMuted(ctx.profile, ctx.platform, ctx.chatId)
      await deps.mutes.setMuted(ctx.profile, ctx.platform, ctx.chatId, !currently, nowMs)
      return { ok: true, code: "chat_muted_now", reply: currently ? "Chat unmuted." : "Chat muted." }
    }
    case "model": {
      if (deps.setModel === undefined) return { ok: false, code: "slash_model_dep_missing", reply: "Model switching is not configured." }
      await deps.setModel(parsed.args)
      return { ok: true, code: "model_set", reply: `Model set to ${parsed.args}.` }
    }
    case "stop": {
      if (deps.stopRun === undefined) return { ok: false, code: "slash_stop_dep_missing", reply: "No run is stoppable here." }
      await deps.stopRun()
      return { ok: true, code: "run_stopped", reply: "Run stopped." }
    }
    case "status":
      return { ok: true, code: "status", reply: `profile=${ctx.profile} platform=${ctx.platform} chat=${ctx.chatId}` }
    case "help":
      return { ok: true, code: "help", reply: "Commands: /mute /model /stop /status /help" }
    default:
      return { ok: false, code: "slash_command_unknown", reply: `Unknown command /${parsed.name}.` }
  }
}

/** Owner identity unification (C08): native = OS user; legacy stamps read as owner. */
export function nativeOwnerSubject(uid: number): string {
  return `uid:${uid}`
}

export function hostOwnerSubject(): string {
  return "host-owner"
}

export function normalizeOwnerSubject(subject: string): string {
  const trimmed = subject.trim()
  if (trimmed.startsWith("auth:v1:")) return hostOwnerSubject()
  if (trimmed.startsWith("uid:") || trimmed.startsWith("sid:")) return trimmed
  return hostOwnerSubject()
}

export function sameOwner(a: string, b: string): boolean {
  return normalizeOwnerSubject(a) === normalizeOwnerSubject(b)
}

/** Restart continuation watermark (C09): redelivered updates at/below the mark skip. */
export class UpdateWatermark {
  private mark: number | null = null
  /** True when the update id is at/below the recorded watermark (skip redelivery). */
  shouldSkip(updateId: number): boolean {
    return this.mark !== null && updateId <= this.mark
  }
  record(updateId: number): void {
    this.mark = this.mark === null ? updateId : Math.max(this.mark, updateId)
  }
  current(): number | null {
    return this.mark
  }
}

export function replayRestoredDeliveries<T extends { platformUpdateId?: number | string }>(
  deliveries: readonly T[],
  watermark: UpdateWatermark,
): T[] {
  return deliveries.filter((d) => {
    const id = typeof d.platformUpdateId === "number" ? d.platformUpdateId : Number(d.platformUpdateId)
    return Number.isFinite(id) && !watermark.shouldSkip(id)
  })
}

/** Profile-from-key recovery (C02): unparseable keys never guess a home. */
export function profileFromGatewaySessionKey(sessionKey: unknown): string | null {
  return sessionKeyProfile(sessionKey)
}

/** Left-core live platforms refuse by exact name; the saved-route target stays addressable (H939). */
export function leftCoreConnectRefusal(name: string): string | null {
  if (!isLeftCorePlatformName(name)) return null
  return `left_core_platform_unavailable: '${name}' is a left-core saved-route target; live transport proof is external and no adapter is bundled`
}

export type { GatewayPlatformId }

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesRelayBotsService {
  relayAdapter: typeof HermesRelayAdapter
  botRelay: HermesBotRelay
  createMessageAgentDeps: typeof createMessageAgentDeps
  botChatProof: typeof botChatProofForSession
  directory: ChannelDirectory
  watermark: UpdateWatermark
  dispatchControl: typeof dispatchControlVerb
  handleSlash: typeof handleGatewaySlashCommand
  sameOwner: typeof sameOwner
}

export function createHermesRelayBotsFeature(deps: { kv?: GatewayKvStore; files?: BotRelayFileStore } = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-relay-bots",
    apiVersion: 1,
    provides: ["hermes-relay-bots"],
    configSchema: { parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}) },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const files = deps.files ?? createInMemoryBotRelayFileStore()
      const botRelay = new HermesBotRelay({ files })
      const kv: GatewayKvStore = deps.kv ?? {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined,
        list: async () => [],
      }
      const service: HermesRelayBotsService = {
        relayAdapter: HermesRelayAdapter,
        botRelay,
        createMessageAgentDeps,
        botChatProof: botChatProofForSession,
        directory: new ChannelDirectory(kv, "default"),
        watermark: new UpdateWatermark(),
        dispatchControl: dispatchControlVerb,
        handleSlash: handleGatewaySlashCommand,
        sameOwner,
      }
      ctx.services.set("hermes-relay-bots", service)
      ctx.services.set(HERMES_MESSAGE_AGENT_ROSTER_KEY, service.createMessageAgentDeps(botRelay).roster)
      ctx.services.set(HERMES_MESSAGE_AGENT_DISPATCH_KEY, service.createMessageAgentDeps(botRelay).messageDispatch)
      ctx.log("hermes-relay-bots ready", {})
      return {}
    },
  })
}
