// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: hermes-agent gateway/platform_adapter.py (transport
// Protocol: connect(dispatch, report_failure, is_reconnect), disconnect,
// send(Outbound) -> Receipt, get_chat_info -> ChatInfo; frozen
// Inbound/Outbound/Media shapes), gateway/platforms/base.py
// (capability degradation, chunking, self/echo filtering),
// gateway/platforms/helpers.py (MessageDeduplicator),
// gateway/platforms/event.py (MessageEvent normalization),
// gateway/platform_registry.py (PlatformEntry with passive check_fn vs
// active ensure_deps_fn), gateway/platform_activation.py (deferred
// registration materialized only with activation evidence),
// gateway/hooks.py (lifecycle hook bus), gateway/session_identity.py
// (routing identity), gateway/response_filters.py (egress redaction),
// persistence/core/keys.py (session key grammar via hermes-state-db.ts).
// W8 rows H492-H521 (S5-G01..G30). Pure contracts over injected
// transports: no network, no timers, no SDK imports at module load.
// Live connect refuses by exact transport dep name or exact secret ref
// name; secret values never appear in any result here.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { redactTextForEgress } from "./hermes-memory-providers.ts"
import { isLiteralTokenLike } from "./messenger-token.ts"
import {
  buildGatewaySessionKey,
  profileFromSessionKeyNamespace,
  sessionKeyNamespaceForProfile,
  sessionKeyProfile,
  type HermesStateHandle,
} from "./hermes-state-db.ts"

export { buildGatewaySessionKey, profileFromSessionKeyNamespace, sessionKeyNamespaceForProfile, sessionKeyProfile }

// ---------------------------------------------------------------------------
// Platform ids: the exact 21 plugin dirs under plugins/platforms/ (S5-P01..P21)
// ---------------------------------------------------------------------------

export const GATEWAY_PLATFORM_IDS = [
  "a2a",
  "bluebubbles",
  "buzz",
  "discord",
  "email",
  "google_chat",
  "irc",
  "line",
  "matrix",
  "mattermost",
  "ntfy",
  "photon",
  "raft",
  "signal",
  "simplex",
  "slack",
  "sms",
  "teams",
  "telegram",
  "whatsapp",
  "whatsapp_cloud",
] as const

export type GatewayPlatformId = (typeof GATEWAY_PLATFORM_IDS)[number]

export function isGatewayPlatformId(value: unknown): value is GatewayPlatformId {
  return typeof value === "string" && (GATEWAY_PLATFORM_IDS as readonly string[]).includes(value)
}

/** Left-core names referenced by webhook saved-route validation (H939/S5-H07 edge). */
export const LEFT_CORE_PLATFORM_NAMES = ["qqbot"] as const
export type LeftCorePlatformName = (typeof LEFT_CORE_PLATFORM_NAMES)[number]

export function isLeftCorePlatformName(value: unknown): value is LeftCorePlatformName {
  return typeof value === "string" && (LEFT_CORE_PLATFORM_NAMES as readonly string[]).includes(value)
}

export const BROADCAST_DM_PLATFORMS: ReadonlySet<string> = new Set(["ntfy", "raft", "a2a"])

// ---------------------------------------------------------------------------
// Normalized message shapes (G03/G07)
// ---------------------------------------------------------------------------

export type GatewayMessageType =
  | "text" | "location" | "photo" | "video" | "audio" | "voice" | "document" | "sticker" | "command"

export type GatewayChatType = "dm" | "group" | "channel" | "thread"

export interface GatewayMediaRef {
  kind: string
  url?: string
  path?: string
  mimeType?: string
  fileName?: string
  sizeBytes?: number
}

export interface NormalizedInbound {
  platform: GatewayPlatformId | string
  platformMessageId: string
  chatId: string
  threadId?: string
  userId: string
  chatType: GatewayChatType
  type: GatewayMessageType
  text: string
  media: GatewayMediaRef[]
  replyToMessageId?: string
  receivedAtMs: number
  platformUpdateId?: string | number
  /** Relay interactive replies carry the prompt-response payload here (G07). */
  promptResponse?: unknown
  autoSkill?: string
  channelPrompt?: string
}

export interface NormalizedOutbound {
  platform: GatewayPlatformId | string
  chatId: string
  threadId?: string
  text: string
  media?: GatewayMediaRef[]
  replyToMessageId?: string
  replyAnchorOverride?: string
  ledgerMessageId?: string
}

export interface GatewayChatInfo {
  name: string
  type: GatewayChatType | string
  chatId: string
}

export type GatewayDeliveryErrorKind =
  | "forbidden" | "chat_not_found" | "thread_not_found" | "rate_limited" | "transient" | "unknown"

export interface GatewayDeliveryResult {
  ok: boolean
  messageId?: string
  errorKind?: GatewayDeliveryErrorKind
  error?: string
  retryAfterSeconds?: number
}

export function deliveryRetryable(result: GatewayDeliveryResult): boolean {
  return result.ok === false && result.retryAfterSeconds !== undefined && result.retryAfterSeconds > 0
}

// ---------------------------------------------------------------------------
// Transport protocol (G03/G04): transport supplies events, never verdicts
// ---------------------------------------------------------------------------

export type GatewayEventDispatch = (event: NormalizedInbound) => void | Promise<void>
export type GatewayFailureReport = (failure: { error: string; retryAfterSeconds?: number }) => void

export interface GatewayTransportConnectOptions {
  dispatch: GatewayEventDispatch
  reportFailure: GatewayFailureReport
  isReconnect: boolean
}

export interface GatewayTransport {
  readonly transportName: string
  connect(options: GatewayTransportConnectOptions): Promise<boolean>
  disconnect(): Promise<void>
  send(outbound: NormalizedOutbound): Promise<GatewayDeliveryResult>
  getChatInfo(chatId: string): Promise<GatewayChatInfo | null>
}

export interface GatewayPlatformAdapterDef {
  id: GatewayPlatformId | string
  label: string
  transportName: string
  secretRefNames: readonly string[]
  capabilities: readonly GatewayCapability[]
  maxMessageLength: number
  supportsCodeBlocks: boolean
  supportsStatusText: boolean
  supportsAsyncDelivery: boolean
  /** Outbound ops beyond plain text, e.g. edit/typing/voice (G05). */
  ops: readonly string[]
  /** Passive env probe name: credential presence makes the entry activatable (G02). */
  activationEnvPrefix?: string
  normalize(payload: unknown): NormalizedInbound | null
  render(outbound: NormalizedOutbound): unknown
  dedupeKey(event: NormalizedInbound): string
  selfUserIds?: readonly string[]
  /** Native card widgets exist only for these card kinds; others degrade to text (G06). */
  nativeCardKinds?: readonly string[]
}

export type GatewayCapability =
  | "text" | "edit" | "delete" | "typing" | "presence" | "draft" | "media_upload"
  | "voice" | "video" | "image" | "document" | "animation" | "thread" | "topic"
  | "reactions" | "clarify_card" | "approval_card" | "choice_picker" | "slash_confirm"
  | "model_picker" | "status_text" | "code_blocks" | "async_delivery"

export const CARD_CALLBACK_PREFIXES = { clarify: "cl", approval: "appr", slashConfirm: "sc" } as const

export function clarifyCallbackId(promptId: string, index: number): string {
  return `${CARD_CALLBACK_PREFIXES.clarify}:${promptId}:${index}`
}

export function approvalCallbackId(promptId: string, choice: string): string {
  return `${CARD_CALLBACK_PREFIXES.approval}:${promptId}:${choice}`
}

export function slashConfirmCallbackId(promptId: string, choice: string): string {
  return `${CARD_CALLBACK_PREFIXES.slashConfirm}:${choice}:${promptId}`
}

// ---------------------------------------------------------------------------
// Capability degradation + chunking (G05/G08)
// ---------------------------------------------------------------------------

export interface DegradedOutbound {
  /** "full" when every requested op is supported, else the text fallback shape. */
  rendered: "full" | "text_fallback" | "media_fallback_notice"
  payload: unknown
  droppedOps: string[]
  notices: string[]
}

const MEDIA_OPS: ReadonlySet<string> = new Set(["send_image", "send_document", "send_voice", "send_video", "send_animation"])

export function degradeOutbound(
  adapter: Pick<GatewayPlatformAdapterDef, "capabilities" | "ops" | "render" | "id">,
  outbound: NormalizedOutbound,
  requestedOps: readonly string[] = [],
): DegradedOutbound {
  const supported = new Set<string>([...adapter.capabilities, ...adapter.ops])
  const droppedOps = requestedOps.filter((op) => !supported.has(op))
  const mediaRequested = (outbound.media ?? []).length > 0
  const wantsMediaOp = requestedOps.some((op) => MEDIA_OPS.has(op))
  if (droppedOps.length === 0 && (!mediaRequested || !wantsMediaOp || supported.has("media_upload"))) {
    return { rendered: "full", payload: adapter.render(outbound), droppedOps: [], notices: [] }
  }
  const notices: string[] = []
  if (mediaRequested && !supported.has("media_upload")) {
    notices.push(`media unavailable on platform '${adapter.id}': sending text only`)
    return {
      rendered: "media_fallback_notice",
      payload: adapter.render({ ...outbound, media: undefined }),
      droppedOps,
      notices,
    }
  }
  return { rendered: "text_fallback", payload: adapter.render(outbound), droppedOps, notices }
}

/** Split text into platform-sized chunks; code fences are closed/reopened at boundaries. */
export function chunkGatewayText(text: string, maxLength: number, supportsCodeBlocks: boolean): string[] {
  const limit = Math.max(1, Math.floor(maxLength))
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit)
    if (cut < limit * 0.5) cut = limit
    let piece = rest.slice(0, cut)
    rest = rest.slice(cut).replace(/^\n/, "")
    if (supportsCodeBlocks) {
      const fences = (piece.match(/```/g) ?? []).length
      if (fences % 2 === 1) {
        piece = `${piece.slice(0, Math.max(0, limit - 4))}\n\`\`\``
        rest = `\`\`\`\n${rest}`
      }
    }
    if (piece.trim() !== "") chunks.push(piece)
  }
  if (rest.trim() !== "") chunks.push(rest)
  return chunks.length > 0 ? chunks : [text.slice(0, limit)]
}

/** 4000-char cap for non-chunking adapters (M12); footer names the saved full output. */
export function capPlatformOutput(text: string, maxPlatformOutput = 4000, savedPath?: string): string {
  if (text.length <= maxPlatformOutput) return text
  const footer = savedPath ? `\n... full output saved to ${savedPath}` : "\n... output truncated"
  return `${text.slice(0, Math.max(0, maxPlatformOutput - footer.length))}${footer}`
}

export const SILENCE_NARRATION = ["*(silent)*", "."] as const

export function isSilenceNarration(text: string): boolean {
  return (SILENCE_NARRATION as readonly string[]).includes(text.trim())
}

// ---------------------------------------------------------------------------
// Self/echo + redelivery filtering (G09) and attachment sanitization (G07)
// ---------------------------------------------------------------------------

export function isSelfEcho(event: NormalizedInbound, selfUserIds: readonly string[]): boolean {
  return selfUserIds.includes(event.userId)
}

/** Per-adapter redelivery set, carried across reconnect by the runner (G09/M02). */
export class GatewayMessageDeduplicator {
  private readonly seen = new Set<string>()
  private readonly capacity: number
  constructor(capacity = 4096) {
    this.capacity = Math.max(1, capacity)
  }
  /** True when the key was already seen (redelivery); otherwise records it and returns false. */
  check(key: string): boolean {
    if (this.seen.has(key)) return true
    this.seen.add(key)
    while (this.seen.size > this.capacity) {
      const oldest = this.seen.values().next().value
      if (oldest === undefined) break
      this.seen.delete(oldest)
    }
    return false
  }
  has(key: string): boolean {
    return this.seen.has(key)
  }
  get size(): number {
    return this.seen.size
  }
}

export function cleanAttachmentFilename(name: string): string {
  const base = name.replace(/^.*[/\\]/, "").replace(/[\u0000-\u001f\u007f]/g, "").trim()
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "")
  return cleaned === "" ? "attachment" : cleaned.slice(0, 128)
}

export function redactGatewayIds(text: string): string {
  return text.replace(/\b(token|secret|password|api[_-]?key)=[^\s&]+/gi, "$1=<redacted>")
}

export function redactGatewayEgress(text: string): string {
  return redactGatewayIds(redactTextForEgress(text))
}

// ---------------------------------------------------------------------------
// Adapter lifecycle state machine (G13/G28 edges) + live connect refusals
// ---------------------------------------------------------------------------

export type GatewayAdapterState = "disconnected" | "connecting" | "connected" | "reconnecting" | "failed"

const LIFECYCLE_TRANSITIONS: Record<GatewayAdapterState, readonly GatewayAdapterState[]> = {
  disconnected: ["connecting"],
  connecting: ["connected", "failed", "disconnected"],
  connected: ["reconnecting", "disconnected", "failed"],
  reconnecting: ["connected", "failed", "disconnected"],
  failed: ["connecting", "disconnected"],
}

export class GatewayAdapterLifecycle {
  state: GatewayAdapterState = "disconnected"
  lastFailure: string | null = null
  /** Returns null on a legal transition, else the refusal code. */
  transition(to: GatewayAdapterState): string | null {
    if (!LIFECYCLE_TRANSITIONS[this.state].includes(to)) {
      return `gateway_adapter_illegal_transition:${this.state}->${to}`
    }
    this.state = to
    return null
  }
}

export interface GatewayConnectResult {
  ok: boolean
  code?: string
  error?: string
  missingTransport?: string
  missingSecretRef?: string
  state: GatewayAdapterState
}

export interface GatewayConnectDeps {
  transport?: GatewayTransport
  /** Exact secret ref NAME (e.g. DISCORD_BOT_TOKEN); presence probe only, value stays inside the transport dep. */
  secretRefName?: string
  hasSecret?: (refName: string) => boolean
  lifecycle?: GatewayAdapterLifecycle
  onEvent?: GatewayEventDispatch
  onFailure?: GatewayFailureReport
}

/**
 * Connect one adapter over its injected transport. Absent transport refuses
 * by exact transport name; absent secret (probe false) refuses by exact ref
 * name. Neither refusal echoes any secret value.
 */
export async function connectGatewayAdapter(
  adapter: GatewayPlatformAdapterDef,
  deps: GatewayConnectDeps,
): Promise<GatewayConnectResult> {
  const lifecycle = deps.lifecycle ?? new GatewayAdapterLifecycle()
  if (deps.transport === undefined) {
    return {
      ok: false,
      code: "gateway_transport_missing",
      error: `gateway_transport_missing: platform '${adapter.id}' requires injected transport '${adapter.transportName}'; none was provided`,
      missingTransport: adapter.transportName,
      state: lifecycle.state,
    }
  }
  const refName = deps.secretRefName ?? adapter.secretRefNames[0]
  if (refName !== undefined) {
    if (deps.hasSecret === undefined) {
      return {
        ok: false,
        code: "gateway_secret_probe_missing",
        error: `gateway_secret_probe_missing: platform '${adapter.id}' requires secret ref '${refName}' but no hasSecret probe dep was provided`,
        missingSecretRef: refName,
        state: lifecycle.state,
      }
    }
    if (!deps.hasSecret(refName)) {
      return {
        ok: false,
        code: "gateway_secret_missing",
        error: `gateway_secret_missing: platform '${adapter.id}' secret ref '${refName}' is not configured`,
        missingSecretRef: refName,
        state: lifecycle.state,
      }
    }
  }
  const illegal = lifecycle.transition("connecting")
  if (illegal !== null) return { ok: false, code: illegal, error: illegal, state: lifecycle.state }
  try {
    const connected = await deps.transport.connect({
      dispatch: deps.onEvent ?? (() => undefined),
      reportFailure: (failure) => {
        lifecycle.lastFailure = redactGatewayIds(failure.error)
        deps.onFailure?.(failure)
      },
      isReconnect: lifecycle.state === "reconnecting",
    })
    if (!connected) {
      lifecycle.transition("failed")
      return { ok: false, code: "gateway_connect_failed", error: `gateway_connect_failed: transport '${adapter.transportName}' reported not connected`, state: lifecycle.state }
    }
    lifecycle.transition("connected")
    return { ok: true, state: lifecycle.state }
  } catch (error) {
    lifecycle.lastFailure = redactGatewayIds(error instanceof Error ? error.message : String(error))
    lifecycle.transition("failed")
    return { ok: false, code: "gateway_connect_failed", error: `gateway_connect_failed: ${lifecycle.lastFailure}`, state: lifecycle.state }
  }
}

export async function disconnectGatewayAdapter(lifecycle: GatewayAdapterLifecycle, transport?: GatewayTransport): Promise<void> {
  if (transport !== undefined) {
    try {
      await transport.disconnect()
    } catch (error) {
      lifecycle.lastFailure = redactGatewayIds(error instanceof Error ? error.message : String(error))
    }
  }
  if (LIFECYCLE_TRANSITIONS[lifecycle.state].includes("disconnected")) lifecycle.transition("disconnected")
}

// ---------------------------------------------------------------------------
// Platform registry + activation (G02), config load (G01/G18)
// ---------------------------------------------------------------------------

export interface PlatformRegistryEntry {
  def: GatewayPlatformAdapterDef
  /** Passive probe: credential presence alone makes the entry activatable. */
  checkFn?: () => boolean
  /** Active dependency ensure: runs only when activation evidence exists (G02). */
  ensureDepsFn?: () => Promise<boolean>
  validateConfig?: (config: GatewayPlatformConfig) => string | null
  requiredEnv: readonly string[]
  maxMessageLength: number
}

export interface GatewayPlatformConfig {
  enabled: boolean
  homeChannel?: string
  extra: Record<string, unknown>
  /** Ref NAME only (env var name); literal secret values are refused at parse. */
  secretRefName?: string
}

export interface GatewayConfig {
  profile: string
  platforms: Partial<Record<string, GatewayPlatformConfig>>
  sessionReset: Record<string, unknown>
  delivery: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function parseGatewayPlatformConfig(input: unknown): GatewayPlatformConfig {
  const rec = isRecord(input) ? input : {}
  const extra = isRecord(rec["extra"]) ? { ...rec["extra"] } : {}
  let secretRefName: string | undefined
  const rawRef = rec["secret_ref_name"] ?? rec["secretRefName"]
  if (typeof rawRef === "string" && rawRef !== "" && !isLiteralTokenLike(rawRef)) secretRefName = rawRef
  return {
    enabled: rec["enabled"] === true,
    homeChannel: typeof rec["home_channel"] === "string" ? (rec["home_channel"] as string) : undefined,
    extra,
    secretRefName,
  }
}

/** G01: layered config parse; env bridge facts arrive as `envPresent` names, never values. */
export function parseGatewayConfig(input: unknown, envPresent: readonly string[] = []): GatewayConfig {
  const rec = isRecord(input) ? input : {}
  const platformsIn = isRecord(rec["platforms"]) ? rec["platforms"] : {}
  const platforms: Partial<Record<string, GatewayPlatformConfig>> = {}
  for (const [name, value] of Object.entries(platformsIn)) {
    platforms[name] = parseGatewayPlatformConfig(value)
  }
  for (const envName of envPresent) {
    const prefix = envName.split("_")[0]!.toLowerCase()
    if (isGatewayPlatformId(prefix) && platforms[prefix] === undefined) {
      platforms[prefix] = { enabled: true, extra: {}, secretRefName: envName }
    }
  }
  return {
    profile: typeof rec["profile"] === "string" ? (rec["profile"] as string) : "default",
    platforms,
    sessionReset: isRecord(rec["session_reset"]) ? rec["session_reset"] : {},
    delivery: isRecord(rec["delivery"]) ? rec["delivery"] : {},
  }
}

export interface PlatformActivationEvidence {
  configBlock?: boolean
  envPrefixPresent?: boolean
  hasCredential?: boolean
  legacyGatewayJson?: boolean
}

/** Deferred registration materializes only with activation evidence (G02). */
export function platformActivationEvidence(evidence: PlatformActivationEvidence): boolean {
  return evidence.configBlock === true || evidence.envPrefixPresent === true || evidence.hasCredential === true || evidence.legacyGatewayJson === true
}

export class GatewayPlatformRegistry {
  private readonly entries = new Map<string, PlatformRegistryEntry>()
  register(entry: PlatformRegistryEntry): void {
    this.entries.set(entry.def.id, entry)
  }
  get(id: string): PlatformRegistryEntry | undefined {
    return this.entries.get(id)
  }
  list(): PlatformRegistryEntry[] {
    return [...this.entries.values()]
  }
  /** Passive check only (no deps ensured): true when the entry may activate. */
  isActivatable(id: string, evidence: PlatformActivationEvidence): boolean {
    const entry = this.entries.get(id)
    if (entry === undefined) return false
    if (entry.checkFn !== undefined) return entry.checkFn()
    return platformActivationEvidence(evidence)
  }
  async ensureActive(id: string): Promise<boolean> {
    const entry = this.entries.get(id)
    if (entry === undefined || entry.ensureDepsFn === undefined) return entry !== undefined
    return entry.ensureDepsFn()
  }
}

// ---------------------------------------------------------------------------
// Lifecycle hook bus (G11) + routing identity (G12) + wake/drain (G28)
// ---------------------------------------------------------------------------

export type GatewayLifecycleEvent =
  | "gateway:startup" | "session:start" | "session:end" | "session:reset"
  | "agent:start" | "agent:step" | "agent:end" | `command:${string}`

export interface GatewayHookContext {
  platform?: string
  userId?: string
  chatId?: string
  threadId?: string
  chatType?: string
  sessionKey?: string
  messagePreview?: string
  responsePreview?: string
  model?: string
  provider?: string
}

type GatewayHookHandler = (ctx: GatewayHookContext) => void | Promise<void>

/** User hook bus: handler errors never block the gateway (G11). */
export class GatewayHookBus {
  private readonly handlers = new Map<string, GatewayHookHandler[]>()
  subscribe(event: GatewayLifecycleEvent, handler: GatewayHookHandler): void {
    const list = this.handlers.get(event) ?? []
    list.push(handler)
    this.handlers.set(event, list)
  }
  async emit(event: GatewayLifecycleEvent, ctx: GatewayHookContext): Promise<{ errors: string[] }> {
    const errors: string[] = []
    const bounded: GatewayHookContext = { ...ctx, messagePreview: ctx.messagePreview?.slice(0, 500) }
    for (const handler of this.handlers.get(event) ?? []) {
      try {
        await handler(bounded)
      } catch (error) {
        errors.push(redactGatewayIds(error instanceof Error ? error.message : String(error)))
      }
    }
    return { errors }
  }
}

export interface RoutingIdentity {
  transportProfile: string
  authorizationHome: string
  turnHome: string
}

export type RoutingIdentityResult =
  | { ok: true; identity: RoutingIdentity }
  | { ok: false; code: "identity_unresolved"; error: string }

/** Multiplexed mismatch drops, never falls through to the default profile (G12/M08). */
export function resolveRoutingIdentity(identity: Partial<RoutingIdentity>): RoutingIdentityResult {
  const { transportProfile, authorizationHome, turnHome } = identity
  if (!transportProfile || !authorizationHome || !turnHome) {
    return { ok: false, code: "identity_unresolved", error: "identity_unresolved: transport profile, authorization home and turn home must all resolve" }
  }
  if (transportProfile !== authorizationHome || authorizationHome !== turnHome) {
    return {
      ok: false,
      code: "identity_unresolved",
      error: `identity_unresolved: routing identity mismatch (transport=${transportProfile} authz=${authorizationHome} turn=${turnHome}); refusing to fall through to a default profile`,
    }
  }
  return { ok: true, identity: { transportProfile, authorizationHome, turnHome } }
}

export type DrainState = "accepting" | "draining" | "drained"

/** Wake + drain control (G28): pure state, the daemon owns any real wakeup. */
export class GatewayDrainControl {
  state: DrainState = "accepting"
  beginDrain(): void {
    if (this.state === "accepting") this.state = "draining"
  }
  completeDrain(): void {
    if (this.state === "draining") this.state = "drained"
  }
  acceptsTurns(): boolean {
    return this.state === "accepting"
  }
}

// ---------------------------------------------------------------------------
// Session routing store over the W3 gateway_routing table (G14)
// ---------------------------------------------------------------------------

export interface GatewayRoutingStore {
  get(scope: string, sessionKey: string): Promise<Record<string, unknown> | null>
  set(scope: string, sessionKey: string, entryJson: string): Promise<void>
}

/** Adapts a HermesStateHandle (gateway_routing table) to the routing store port. */
export function stateDbGatewayRoutingStore(handle: HermesStateHandle): GatewayRoutingStore {
  return {
    async get(scope: string, sessionKey: string): Promise<Record<string, unknown> | null> {
      return handle.getGatewayRouting(scope, sessionKey)
    },
    async set(scope: string, sessionKey: string, entryJson: string): Promise<void> {
      handle.setGatewayRouting({ scope, sessionKey, entryJson })
    },
  }
}

export function createInMemoryGatewayRoutingStore(): GatewayRoutingStore {
  const rows = new Map<string, string>()
  return {
    async get(scope: string, sessionKey: string): Promise<Record<string, unknown> | null> {
      const raw = rows.get(`${scope}\u0000${sessionKey}`)
      if (raw === undefined) return null
      try {
        const parsed = JSON.parse(raw) as unknown
        return isRecord(parsed) ? { ...parsed, scope, sessionKey } : null
      } catch {
        return null
      }
    },
    async set(scope: string, sessionKey: string, entryJson: string): Promise<void> {
      rows.set(`${scope}\u0000${sessionKey}`, entryJson)
    },
  }
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesGatewayCoreService {
  platformIds: typeof GATEWAY_PLATFORM_IDS
  registry: GatewayPlatformRegistry
  parseConfig: typeof parseGatewayConfig
  capabilityDegrade: typeof degradeOutbound
  chunkText: typeof chunkGatewayText
  deduplicator: GatewayMessageDeduplicator
  isSelfEcho: typeof isSelfEcho
  hooks: GatewayHookBus
  drain: GatewayDrainControl
  sessionKeyFor: (profile: string, event: NormalizedInbound) => string
  profileFromKey: typeof sessionKeyProfile
}

export function createHermesGatewayCoreFeature(): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-gateway-core",
    apiVersion: 1,
    provides: ["hermes-gateway-core"],
    configSchema: { parse: (input: unknown) => (isRecord(input) ? input : {}) },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const registry = new GatewayPlatformRegistry()
      const service: HermesGatewayCoreService = {
        platformIds: GATEWAY_PLATFORM_IDS,
        registry,
        parseConfig: parseGatewayConfig,
        capabilityDegrade: degradeOutbound,
        chunkText: chunkGatewayText,
        deduplicator: new GatewayMessageDeduplicator(),
        isSelfEcho,
        hooks: new GatewayHookBus(),
        drain: new GatewayDrainControl(),
        sessionKeyFor: (profile: string, event: NormalizedInbound) =>
          buildGatewaySessionKey(profile, [
            event.platform,
            event.chatType,
            event.chatId,
            ...(event.threadId ? [event.threadId] : []),
            ...(BROADCAST_DM_PLATFORMS.has(event.platform) ? [] : [event.userId]),
          ]),
        profileFromKey: sessionKeyProfile,
      }
      ctx.services.set("hermes-gateway-core", service)
      ctx.log("hermes-gateway-core ready", { platforms: GATEWAY_PLATFORM_IDS.length })
      return {}
    },
  })
}
