// Daemon messenger loops (DORI-COMPAT-PLAN 2.6 messenger inbound/presence
// row, 3.5 W4a daemon part, 6 R4, 7 W4a exit). Timers and network polling
// live ONLY here in the companion daemon, mirroring src/daemon/dori-timers.ts:
// injected scheduler and fetch, a { stop, tickNow, status } handle, and
// failures recorded in status while the loop continues on the next tick.
//
// INBOUND SURFACE: accepted messages append to
// <doriRoot>/messenger/inbound.jsonl via appendJsonlFirstCloseWins keyed on
// the composite "id" field (telegram:<updateId>, slack:<event_id or
// channel:ts>, discord:<messageId>). The thread ledger
// (dori-messenger service, thread-ledger.json) records SENDS only and is
// never written here; inbound.jsonl is the inbound surface and the two
// files are not mixed.
//
// OPT-IN: a platform loop starts only when BOTH a token ref is configured
// (deps.tokenRefs[platform], else config platforms.<p>.tokenRef parsed by
// parseDoriMessengerConfig from deps.config) AND deps.enabled[platform] is
// explicitly true. Anything else reports mode "not_configured" honestly and
// never polls. Telegram additionally requires deps.fetchFn. Slack and
// Discord have no long-poll in core: without an injected watch runner they
// report mode "external_watch" (enabled:false), never fake polling.
//
// TOKEN DISCIPLINE (R4): token values are loaded at the poll boundary via
// loadTokenFromRef and used only inside the Telegram bot URL path, following
// the existing fetch-adapter precedent in dori-messenger.ts. The value is
// never stored in status, results, inbound entries, or error text: every
// error string recorded or handed to onError is scrubbed by replacing the
// token substring with "[redacted]". Slack/Discord watch runners own their
// own auth externally; this module never loads those tokens.

import { timingSafeEqual } from "node:crypto"
import { join } from "node:path"
import {
  appendJsonlFirstCloseWins,
  atomicWriteJson,
  DoriSdkError,
  readJsonSafe,
  readJsonlFirstCloseWins,
  type AppendJsonlResult,
} from "../kernel/dori-helpers.ts"
import {
  MESSENGER_PLATFORMS,
  parseDoriMessengerConfig,
  type DoriMessengerConfig,
  type MessengerPlatform,
} from "../features/dori-messenger.ts"
import { loadTokenFromRef } from "../features/messenger-token.ts"
import {
  resolveDoriRoot,
  type DoriClearIntervalFn,
  type DoriRootInput,
  type DoriSetIntervalFn,
} from "./dori-timers.ts"

export const MESSENGER_POLL_INTERVAL_MS = 30_000

export const MESSENGER_PRESENCE_STATUSES = ["online", "idle", "dnd", "invisible"] as const
export type MessengerPresenceStatus = (typeof MESSENGER_PRESENCE_STATUSES)[number]

// ---------------------------------------------------------------------------
// Inbound message shapes and pure step functions
// ---------------------------------------------------------------------------

export interface TelegramInboundMessage {
  platform: "telegram"
  id: string
  channel: string
  senderId: string
  text: string
  at: string
  updateId: number
}

export interface SlackInboundMessage {
  platform: "slack"
  id: string
  channel: string
  senderId: string
  text: string
  at: string
  ts: string
  eventId?: string
}

export interface DiscordInboundMessage {
  platform: "discord"
  id: string
  channel: string
  senderId: string
  text: string
  at: string
  messageId: string
}

export type MessengerInboundMessage = TelegramInboundMessage | SlackInboundMessage | DiscordInboundMessage

export interface MessengerProcessContext {
  /** Exact sender ids. Telegram/Discord entries must be all-digits to ever
   * match; non-numeric entries are ignored and never match anything. */
  ownerIds?: readonly string[]
  /** When provided and non-empty, the message channel must be listed. */
  allowedChatIds?: readonly string[]
  /** Fallback timestamp (epoch ms) when the payload carries no usable time. */
  nowMs?: number
}

export interface TelegramProcessResult {
  accepted: boolean
  reason?: string
  message?: TelegramInboundMessage
}

export interface SlackProcessResult {
  accepted: boolean
  reason?: string
  message?: SlackInboundMessage
}

export interface DiscordProcessResult {
  accepted: boolean
  reason?: string
  message?: DiscordInboundMessage
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function isoAt(epochMs: number): string {
  const date = new Date(epochMs)
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString()
}

function fallbackAt(ctx: MessengerProcessContext): string {
  return ctx.nowMs !== undefined && Number.isFinite(ctx.nowMs) ? isoAt(ctx.nowMs) : isoAt(0)
}

/** Owner gate. No configured owners means no gate. Numeric platforms
 * (telegram, discord) only honor all-digit entries, compared as canonical
 * decimal strings against the sender id string. Slack matches exactly. */
function ownerAllowed(ownerIds: readonly string[] | undefined, senderId: string, numeric: boolean): boolean {
  if (ownerIds === undefined || ownerIds.length === 0) return true
  for (const entry of ownerIds) {
    const candidate = typeof entry === "string" ? entry.trim() : ""
    if (candidate === "") continue
    if (numeric && !/^\d+$/.test(candidate)) continue
    if (candidate === senderId) return true
  }
  return false
}

function chatAllowed(allowedChatIds: readonly string[] | undefined, channel: string): boolean {
  if (allowedChatIds === undefined || allowedChatIds.length === 0) return true
  return allowedChatIds.some((entry) => typeof entry === "string" && entry.trim() === channel)
}

/**
 * Strict Telegram update parse. update_id, message.chat.id, and
 * message.from.id must be safe-integer numbers (strings refuse as
 * malformed). Reasons: malformed_update, malformed_update_id,
 * malformed_message, malformed_chat_id, malformed_sender_id,
 * owner_not_allowed, chat_not_allowed. Text is message.text when it is a
 * string, else "" (non-text updates still accept when gates pass).
 * at is the ISO time of message.date (unix seconds) when usable, else
 * ctx.nowMs, else the epoch.
 */
export function processTelegramUpdate(update: unknown, ctx: MessengerProcessContext = {}): TelegramProcessResult {
  if (!isRecord(update)) return { accepted: false, reason: "malformed_update" }
  const updateId = update["update_id"]
  if (!isSafeInteger(updateId) || updateId < 0) return { accepted: false, reason: "malformed_update_id" }
  const messageRaw = update["message"]
  if (!isRecord(messageRaw)) return { accepted: false, reason: "malformed_message" }
  const chatRaw = messageRaw["chat"]
  if (!isRecord(chatRaw) || !isSafeInteger(chatRaw["id"])) return { accepted: false, reason: "malformed_chat_id" }
  const fromRaw = messageRaw["from"]
  if (!isRecord(fromRaw) || !isSafeInteger(fromRaw["id"])) return { accepted: false, reason: "malformed_sender_id" }
  const channel = String(chatRaw["id"])
  const senderId = String(fromRaw["id"])
  if (!ownerAllowed(ctx.ownerIds, senderId, true)) return { accepted: false, reason: "owner_not_allowed" }
  if (!chatAllowed(ctx.allowedChatIds, channel)) return { accepted: false, reason: "chat_not_allowed" }
  const dateRaw = messageRaw["date"]
  const at =
    typeof dateRaw === "number" && Number.isFinite(dateRaw) && dateRaw >= 0
      ? isoAt(Math.round(dateRaw * 1000))
      : fallbackAt(ctx)
  return {
    accepted: true,
    message: {
      platform: "telegram",
      id: `telegram:${updateId}`,
      channel,
      senderId,
      text: typeof messageRaw["text"] === "string" ? messageRaw["text"] : "",
      at,
      updateId,
    },
  }
}

/**
 * Slack dedupe key, precisely: when event_id is a non-empty string the key
 * is "event_id:<event_id>"; otherwise, when ts (string or number) and
 * channel (non-empty string) are both present the key is
 * "ts_channel:<channel>:<ts>"; otherwise the event has no key and is never
 * deduped. Two events sharing ts+channel but carrying different event_ids
 * therefore both survive. Pure, order-preserving, first occurrence wins.
 */
export function slackEventKey(event: unknown): string | undefined {
  if (!isRecord(event)) return undefined
  const eventId = nonEmptyString(event["event_id"])
  if (eventId !== undefined) return `event_id:${eventId}`
  const channel = nonEmptyString(event["channel"])
  const tsRaw = event["ts"]
  const ts =
    typeof tsRaw === "number" && Number.isFinite(tsRaw)
      ? String(tsRaw)
      : nonEmptyString(tsRaw)
  if (channel !== undefined && ts !== undefined) return `ts_channel:${channel}:${ts}`
  return undefined
}

export function dedupeSlackEvents<T>(events: readonly T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const event of events) {
    const key = slackEventKey(event)
    if (key !== undefined) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    out.push(event)
  }
  return out
}

/**
 * Minimal Slack event parse. Only type "message" events without a subtype
 * and with channel, user, and a numeric ts become messages; everything else
 * refuses with unsupported_event (reactions, edits, bot subtypes) or a
 * malformed_* reason (malformed_event, malformed_channel,
 * malformed_sender_id, malformed_ts). Owner and channel gates then apply.
 */
export function processSlackEvent(event: unknown, ctx: MessengerProcessContext = {}): SlackProcessResult {
  if (!isRecord(event)) return { accepted: false, reason: "malformed_event" }
  if (event["type"] !== "message" || event["subtype"] !== undefined) {
    return { accepted: false, reason: "unsupported_event" }
  }
  const channel = nonEmptyString(event["channel"])
  if (channel === undefined) return { accepted: false, reason: "malformed_channel" }
  const senderId = nonEmptyString(event["user"])
  if (senderId === undefined) return { accepted: false, reason: "malformed_sender_id" }
  const tsRaw = event["ts"]
  const ts =
    typeof tsRaw === "number" && Number.isFinite(tsRaw) ? String(tsRaw) : nonEmptyString(tsRaw)
  if (ts === undefined) return { accepted: false, reason: "malformed_ts" }
  const tsSeconds = Number(ts)
  if (!Number.isFinite(tsSeconds) || tsSeconds < 0) return { accepted: false, reason: "malformed_ts" }
  const atDate = new Date(Math.round(tsSeconds * 1000))
  if (!Number.isFinite(atDate.getTime())) return { accepted: false, reason: "malformed_ts" }
  if (!ownerAllowed(ctx.ownerIds, senderId, false)) return { accepted: false, reason: "owner_not_allowed" }
  if (!chatAllowed(ctx.allowedChatIds, channel)) return { accepted: false, reason: "chat_not_allowed" }
  const eventId = nonEmptyString(event["event_id"])
  return {
    accepted: true,
    message: {
      platform: "slack",
      id: eventId !== undefined ? `slack:${eventId}` : `slack:${channel}:${ts}`,
      channel,
      senderId,
      text: typeof event["text"] === "string" ? event["text"] : "",
      at: atDate.toISOString(),
      ts,
      ...(eventId !== undefined ? { eventId } : {}),
    },
  }
}

/**
 * Tolerant Discord gateway message parse (MESSAGE_CREATE shape). id,
 * channel_id, and author.id accept non-empty strings or safe integers and
 * are normalized to strings. Reasons mirror the other platforms plus
 * bot_author for author.bot === true. Text is content when string, else "".
 * at is the normalized ISO timestamp when parseable, else ctx.nowMs, else
 * the epoch.
 */
export function processDiscordMessage(message: unknown, ctx: MessengerProcessContext = {}): DiscordProcessResult {
  if (!isRecord(message)) return { accepted: false, reason: "malformed_message" }
  const idRaw = message["id"]
  const messageId =
    typeof idRaw === "string" && idRaw.trim() !== "" ? idRaw.trim() : isSafeInteger(idRaw) ? String(idRaw) : undefined
  if (messageId === undefined) return { accepted: false, reason: "malformed_message_id" }
  const channelRaw = message["channel_id"]
  const channel =
    typeof channelRaw === "string" && channelRaw.trim() !== ""
      ? channelRaw.trim()
      : isSafeInteger(channelRaw)
        ? String(channelRaw)
        : undefined
  if (channel === undefined) return { accepted: false, reason: "malformed_channel" }
  const authorRaw = message["author"]
  if (!isRecord(authorRaw)) return { accepted: false, reason: "malformed_sender_id" }
  const authorIdRaw = authorRaw["id"]
  const senderId =
    typeof authorIdRaw === "string" && authorIdRaw.trim() !== ""
      ? authorIdRaw.trim()
      : isSafeInteger(authorIdRaw)
        ? String(authorIdRaw)
        : undefined
  if (senderId === undefined) return { accepted: false, reason: "malformed_sender_id" }
  if (authorRaw["bot"] === true) return { accepted: false, reason: "bot_author" }
  if (!ownerAllowed(ctx.ownerIds, senderId, true)) return { accepted: false, reason: "owner_not_allowed" }
  if (!chatAllowed(ctx.allowedChatIds, channel)) return { accepted: false, reason: "chat_not_allowed" }
  const tsRaw = message["timestamp"]
  let at = fallbackAt(ctx)
  if (typeof tsRaw === "string" && tsRaw.trim() !== "") {
    const parsed = Date.parse(tsRaw)
    if (Number.isFinite(parsed)) at = isoAt(parsed)
  } else if (typeof tsRaw === "number" && Number.isFinite(tsRaw) && tsRaw >= 0) {
    at = isoAt(Math.round(tsRaw))
  }
  return {
    accepted: true,
    message: {
      platform: "discord",
      id: `discord:${messageId}`,
      channel,
      senderId,
      text: typeof message["content"] === "string" ? message["content"] : "",
      at,
      messageId,
    },
  }
}

// ---------------------------------------------------------------------------
// Presence payload builders (pure; invalid status throws a usage error)
// ---------------------------------------------------------------------------

export type SlackPresencePayload = { presence: "active" | "away" }
export type DiscordPresencePayload = { status: MessengerPresenceStatus }
export type MessengerPresencePayload = SlackPresencePayload | DiscordPresencePayload

function assertPresenceStatus(status: unknown): MessengerPresenceStatus {
  if (typeof status === "string" && (MESSENGER_PRESENCE_STATUSES as readonly string[]).includes(status)) {
    return status as MessengerPresenceStatus
  }
  throw new DoriSdkError("usage", `invalid presence status: expected one of ${MESSENGER_PRESENCE_STATUSES.join(", ")}`, {
    code: "invalid_presence_status",
    hint: `Pass presence status as one of ${MESSENGER_PRESENCE_STATUSES.join(", ")}.`,
  })
}

/** Slack users.setPresence shape: online maps to "active", every other
 * defined status maps to "away" (Slack has no idle/dnd/invisible values). */
export function buildSlackPresencePayload(status: string): SlackPresencePayload {
  const valid = assertPresenceStatus(status)
  return { presence: valid === "online" ? "active" : "away" }
}

/** Discord gateway presence shape: the status enum passes through. */
export function buildDiscordPresencePayload(status: string): DiscordPresencePayload {
  return { status: assertPresenceStatus(status) }
}

// ---------------------------------------------------------------------------
// Inbound file helpers
// ---------------------------------------------------------------------------

export function messengerInboundPath(doriRoot: string): string {
  return join(doriRoot, "messenger", "inbound.jsonl")
}

export function telegramOffsetPath(doriRoot: string): string {
  return join(doriRoot, "messenger", "telegram-offset.json")
}

/**
 * Appends one accepted inbound message to inbound.jsonl, deduped by the
 * composite id field (first close wins). Returns the kernel append result:
 * { appended: true } on write, or { appended: false, existing } when the id
 * is already stored.
 */
export function appendInbound(
  doriRoot: string,
  entry: MessengerInboundMessage,
): AppendJsonlResult<MessengerInboundMessage> {
  return appendJsonlFirstCloseWins(messengerInboundPath(doriRoot), entry, { keyField: "id" })
}

export function readInboundCount(inboundPath: string): number {
  try {
    return readJsonlFirstCloseWins<MessengerInboundMessage>(inboundPath, { keyField: "id" }).length
  } catch {
    return 0
  }
}

// ---------------------------------------------------------------------------
// Loop engine
// ---------------------------------------------------------------------------

export interface MessengerPresencePortObject {
  setPresence(payload: MessengerPresencePayload): Promise<unknown> | unknown
}
export type MessengerPresencePortFn = (payload: MessengerPresencePayload) => Promise<unknown> | unknown
export type MessengerPresencePort = MessengerPresencePortObject | MessengerPresencePortFn

export interface MessengerWatchRunInput {
  platform: MessengerPlatform
  argv?: string[]
}

export interface MessengerWatchRunObjectResult {
  stdout?: string
  lines?: readonly string[]
  stderr?: string
  status?: number
  error?: string
}

export type MessengerWatchRunnerFn = (
  input: MessengerWatchRunInput,
) => Promise<unknown> | unknown
export interface MessengerWatchRunnerPortObject {
  run(input: MessengerWatchRunInput): Promise<unknown> | unknown
}
export type MessengerWatchRunner = MessengerWatchRunnerFn | MessengerWatchRunnerPortObject

/** Telegram offset persistence port. When absent, the offset file at
 * <doriRoot>/messenger/telegram-offset.json is used atomically. */
export interface TelegramOffsetStorePort {
  load(): number | undefined
  save(offset: number): void
}

export interface MessengerScheduler {
  setIntervalFn?: DoriSetIntervalFn
  clearIntervalFn?: DoriClearIntervalFn
}

export interface MessengerLoopErrorInfo {
  platform: MessengerPlatform
  at: number
  /** Scrubbed one-line error text, safe to log. */
  message: string
}

export interface StartMessengerLoopsDeps extends DoriRootInput {
  /** Per-platform token refs (env:NAME or file:<path>). Overrides config. */
  tokenRefs?: Partial<Record<MessengerPlatform, string>>
  /** Durable config value, parsed through parseDoriMessengerConfig (the
   * platforms.<p>.{tokenRef,ownerIds,channels} shape). */
  config?: unknown
  /** Explicit per-platform opt-in. Absent or false means the loop does not
   * start. A bare boolean applies to every platform. Default false. */
  enabled?: boolean | Partial<Record<MessengerPlatform, boolean>>
  /** Per-platform owner id overrides; wins over config ownerIds. */
  ownerIds?: Partial<Record<MessengerPlatform, readonly string[]>>
  /** Per-platform channel allowlists; wins over config channels. */
  allowedChatIds?: Partial<Record<MessengerPlatform, readonly string[]>>
  /** Required for the Telegram poll loop. Injected in tests. */
  fetchFn?: typeof fetch
  /** Env consulted for env: token refs. Defaults to process.env. */
  env?: NodeJS.ProcessEnv
  /** Injected scheduler; per-field deps.setIntervalFn wins when both given. */
  scheduler?: MessengerScheduler
  setIntervalFn?: DoriSetIntervalFn
  clearIntervalFn?: DoriClearIntervalFn
  now?: () => number
  pollIntervalMs?: number
  /** Receives a scrubbed Error (token substring replaced) plus info. */
  onError?: (error: Error, info: MessengerLoopErrorInfo) => void
  /** Per-platform watch runners for slack/discord inbound. The runner owns
   * execution and auth; this module passes argv and parses stdout lines. */
  watchRunners?: Partial<Record<MessengerPlatform, MessengerWatchRunner>>
  /** Per-platform argv handed to the watch runner input. */
  watchArgv?: Partial<Record<MessengerPlatform, readonly string[]>>
  /** Per-platform presence ports (slack/discord). Absent means the status
   * reports presence "not_configured" and nothing is sent. */
  presencePorts?: Partial<Record<MessengerPlatform, MessengerPresencePort>>
  /** Presence status sent on start and each tick. Default "online". */
  presenceStatus?: string
  /** Telegram offset store override; default is the offset file. */
  telegramOffsetStore?: TelegramOffsetStorePort
}

export type MessengerLoopMode = "poll" | "watch" | "external_watch" | "not_configured"
export type MessengerPresenceState = "not_configured" | "active" | "unsupported" | "error"

export interface MessengerPlatformLoopStatus {
  enabled: boolean
  mode: MessengerLoopMode
  configured: boolean
  presence: MessengerPresenceState
  lastPollAt?: number
  lastError?: string
  /** Telegram only: the next getUpdates offset. */
  lastOffset?: number
}

export interface MessengerLoopsStatus {
  running: boolean
  doriRoot: string
  dataDir: string
  inboundPath: string
  inboundCount: number
  platforms: Record<MessengerPlatform, MessengerPlatformLoopStatus>
}

export interface MessengerPlatformTickResult {
  platform: MessengerPlatform
  mode: MessengerLoopMode
  ran: boolean
  accepted: number
  rejected: number
  appended: number
  error?: string
}

export interface MessengerPresenceTickResult {
  sent: boolean
  error?: string
}

export interface MessengerTickNowResult {
  platforms: Partial<Record<MessengerPlatform, MessengerPlatformTickResult>>
  presence: Partial<Record<MessengerPlatform, MessengerPresenceTickResult>>
}

export interface MessengerIngestResult {
  accepted: boolean
  reason?: string
  error?: string
  message?: MessengerInboundMessage
  appended?: boolean
}

export interface MessengerLoopsHandle {
  stop(): void
  tickNow(platform?: MessengerPlatform): Promise<MessengerTickNowResult>
  /** Webhook/bridge ingress: process one externally delivered event through
   * the same owner/chat gates and inbound.jsonl append as the watch ticks.
   * Optional on the structural type so partial test fakes stay valid; the
   * daemon route refuses 503 when a handle has no ingest. */
  ingest?(platform: MessengerPlatform, event: unknown): MessengerIngestResult
  status(): MessengerLoopsStatus
  doriRoot: string
  dataDir: string
  inboundPath: string
  telegramOffsetPath: string
}

interface PlatformState {
  platform: MessengerPlatform
  configured: boolean
  explicitlyEnabled: boolean
  mode: MessengerLoopMode
  presence: MessengerPresenceState
  lastPollAt?: number
  lastError?: string
  inFlight: boolean
  presenceInFlight: boolean
}

function usageError(message: string, hint: string): DoriSdkError {
  return new DoriSdkError("usage", message, { hint })
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function scrubSecret(text: string, secret: string): string {
  if (secret === "") return text
  return text.split(secret).join("[redacted]")
}

function oneLineScrubbed(text: string, secret: string): string {
  const scrubbed = scrubSecret(text, secret).replace(/\s+/g, " ").trim().slice(0, 300)
  return scrubbed === "" ? "internal error" : scrubbed
}

function payloadErrorText(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined
  const description = payload["description"]
  if (typeof description === "string" && description !== "") return description
  const error = payload["error"]
  if (typeof error === "string" && error !== "") return error
  return undefined
}

function hasPresencePort(port: MessengerPresencePort | undefined): boolean {
  if (port === undefined || port === null) return false
  if (typeof port === "function") return true
  return typeof (port as MessengerPresencePortObject).setPresence === "function"
}

function hasWatchRunner(runner: MessengerWatchRunner | undefined): boolean {
  if (runner === undefined || runner === null) return false
  if (typeof runner === "function") return true
  return typeof (runner as MessengerWatchRunnerPortObject).run === "function"
}

async function callPresencePort(port: MessengerPresencePort, payload: MessengerPresencePayload): Promise<void> {
  if (typeof port === "function") {
    await port(payload)
    return
  }
  await port.setPresence(payload)
}

async function callWatchRunner(runner: MessengerWatchRunner, input: MessengerWatchRunInput): Promise<unknown> {
  if (typeof runner === "function") return await runner(input)
  return await runner.run(input)
}

interface ParsedWatchOutput {
  events: unknown[]
  malformedLines: number
}

/** Normalizes a watch runner result into events. Accepts a stdout string, a
 * { stdout } or { lines } object, or an array whose string entries are JSON
 * lines and whose object entries are events directly. Throws on runner
 * error fields and non-zero status. */
function parseWatchOutput(result: unknown): ParsedWatchOutput {
  const events: unknown[] = []
  let malformedLines = 0
  const ingestLines = (lines: readonly string[]): void => {
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed === "") continue
      try {
        events.push(JSON.parse(trimmed) as unknown)
      } catch {
        malformedLines += 1
      }
    }
  }
  if (typeof result === "string") {
    ingestLines(result.split("\n"))
    return { events, malformedLines }
  }
  if (Array.isArray(result)) {
    for (const entry of result) {
      if (typeof entry === "string") {
        ingestLines([entry])
      } else {
        events.push(entry)
      }
    }
    return { events, malformedLines }
  }
  if (isRecord(result)) {
    const errorField = nonEmptyString(result["error"])
    if (errorField !== undefined) throw new Error(errorField)
    const status = result["status"]
    const stderr = typeof result["stderr"] === "string" ? result["stderr"].trim() : ""
    if (typeof status === "number" && status !== 0) {
      throw new Error(stderr !== "" ? `watch runner failed: ${stderr}` : `watch runner failed with status ${status}`)
    }
    const lines = result["lines"]
    if (Array.isArray(lines)) {
      ingestLines(lines.filter((line): line is string => typeof line === "string"))
      return { events, malformedLines }
    }
    const stdout = result["stdout"]
    if (typeof stdout === "string") {
      ingestLines(stdout.split("\n"))
      return { events, malformedLines }
    }
  }
  throw new Error("watch runner returned an unreadable result")
}

function dedupeDiscordById(events: readonly unknown[]): unknown[] {
  const seen = new Set<string>()
  const out: unknown[] = []
  for (const event of events) {
    let key: string | undefined
    if (isRecord(event)) {
      const raw = event["id"]
      if (typeof raw === "string" && raw.trim() !== "") key = `id:${raw.trim()}`
      else if (isSafeInteger(raw)) key = `id:${raw}`
    }
    if (key !== undefined) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    out.push(event)
  }
  return out
}

function loadPersistedOffset(offsetPath: string, store: TelegramOffsetStorePort | undefined): number {
  try {
    if (store !== undefined) {
      const loaded = store.load()
      return typeof loaded === "number" && Number.isSafeInteger(loaded) && loaded >= 0 ? loaded : 0
    }
  } catch {
    return 0
  }
  const raw = readJsonSafe<unknown>(offsetPath)
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return raw
  if (isRecord(raw)) {
    const offset = raw["offset"]
    if (typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0) return offset
  }
  return 0
}

/**
 * Starts the daemon messenger loops. Scheduling mirrors startDoriTimers:
 * one interval per active platform at pollIntervalMs (default 30000),
 * presence sent on start and on every tick for platforms with a presence
 * port, in-flight ticks never overlap themselves, and a throwing tick is
 * recorded (scrubbed) in status while the loop continues.
 *
 * Telegram tick: load the token at the poll boundary, GET
 * https://api.telegram.org/bot<TOKEN>/getUpdates?offset=<n>&timeout=0
 * (timeout 0 is the non-blocking poll step; the interval owns pacing),
 * process each update through processTelegramUpdate, append accepted
 * messages to inbound.jsonl, and advance the offset past the maximum valid
 * update_id seen (accepted or rejected, so rejected updates are not
 * re-polled forever), persisted atomically or through the offset store.
 * Fetch failure leaves the offset unchanged.
 */
export function startMessengerLoops(deps: StartMessengerLoopsDeps): MessengerLoopsHandle {
  if (deps === null || typeof deps !== "object" || Array.isArray(deps)) {
    throw usageError("startMessengerLoops requires a deps object", "Pass { agentDir or dataDir or doriRoot, ... }.")
  }
  const resolved = resolveDoriRoot(deps)
  const doriRoot = resolved.doriRoot
  const inboundPath = messengerInboundPath(doriRoot)
  const offsetPath = telegramOffsetPath(doriRoot)
  const config: DoriMessengerConfig = parseDoriMessengerConfig(deps.config ?? {})
  const pollIntervalMs = deps.pollIntervalMs ?? MESSENGER_POLL_INTERVAL_MS
  if (typeof pollIntervalMs !== "number" || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw usageError("pollIntervalMs must be a finite number > 0", "Pass pollIntervalMs as a positive millisecond interval.")
  }
  const presenceStatus: MessengerPresenceStatus =
    deps.presenceStatus === undefined ? "online" : assertPresenceStatus(deps.presenceStatus)
  const setIntervalFn: DoriSetIntervalFn =
    deps.setIntervalFn ?? deps.scheduler?.setIntervalFn ?? ((callback, ms) => setInterval(callback, ms))
  const clearIntervalFn: DoriClearIntervalFn =
    deps.clearIntervalFn ??
    deps.scheduler?.clearIntervalFn ??
    ((handle) => clearInterval(handle as ReturnType<typeof setInterval>))
  if (typeof setIntervalFn !== "function" || typeof clearIntervalFn !== "function") {
    throw usageError("scheduler functions must be functions", "Pass setIntervalFn and clearIntervalFn functions or omit them for the globals.")
  }
  if (deps.now !== undefined && typeof deps.now !== "function") {
    throw usageError("now must be a clock function", "Pass now as a () => number clock or omit it for Date.now.")
  }
  const nowFn: () => number = deps.now ?? Date.now
  const readNow = (): number => {
    const value = nowFn()
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw usageError("now must return a finite epoch-millisecond number >= 0", "Pass now returning epoch milliseconds.")
    }
    return value
  }
  const safeNow = (): number => {
    try {
      return readNow()
    } catch {
      return Date.now()
    }
  }

  const tokenRefOf = (platform: MessengerPlatform): string | undefined =>
    nonEmptyString(deps.tokenRefs?.[platform]) ?? config.platforms?.[platform]?.tokenRef
  const enabledOf = (platform: MessengerPlatform): boolean => {
    if (typeof deps.enabled === "boolean") return deps.enabled === true
    return deps.enabled?.[platform] === true
  }
  const ownerIdsOf = (platform: MessengerPlatform): readonly string[] | undefined =>
    deps.ownerIds?.[platform] ?? config.platforms?.[platform]?.ownerIds
  const allowedOf = (platform: MessengerPlatform): readonly string[] | undefined =>
    deps.allowedChatIds?.[platform] ?? config.platforms?.[platform]?.channels

  const states = new Map<MessengerPlatform, PlatformState>()
  for (const platform of MESSENGER_PLATFORMS) {
    const configured = tokenRefOf(platform) !== undefined
    const explicitlyEnabled = enabledOf(platform)
    let mode: MessengerLoopMode = "not_configured"
    if (configured && explicitlyEnabled) {
      if (platform === "telegram") {
        mode = deps.fetchFn !== undefined ? "poll" : "not_configured"
      } else if (hasWatchRunner(deps.watchRunners?.[platform])) {
        mode = "watch"
      } else {
        mode = "external_watch"
      }
    }
    states.set(platform, {
      platform,
      configured,
      explicitlyEnabled,
      mode,
      presence: platform === "telegram" ? "unsupported" : "not_configured",
      inFlight: false,
      presenceInFlight: false,
    })
  }

  let running = true
  let telegramOffset = loadPersistedOffset(offsetPath, deps.telegramOffsetStore)
  const intervalHandles: unknown[] = []

  const recordError = (state: PlatformState, rawError: unknown, secret = ""): string => {
    const message = oneLineScrubbed(errorText(rawError), secret)
    state.lastError = message
    if (deps.onError !== undefined) {
      try {
        deps.onError(new Error(message), { platform: state.platform, at: safeNow(), message })
      } catch {
        // Error reporting must never crash the loop.
      }
    }
    return message
  }

  const runPresence = async (platform: MessengerPlatform): Promise<MessengerPresenceTickResult> => {
    const state = states.get(platform)
    if (state === undefined || platform === "telegram") return { sent: false }
    const port = deps.presencePorts?.[platform]
    if (!hasPresencePort(port) || port === undefined) return { sent: false }
    if (state.presenceInFlight) return { sent: false }
    state.presenceInFlight = true
    try {
      const payload: MessengerPresencePayload =
        platform === "slack" ? buildSlackPresencePayload(presenceStatus) : buildDiscordPresencePayload(presenceStatus)
      await callPresencePort(port, payload)
      state.presence = "active"
      return { sent: true }
    } catch (err) {
      state.presence = "error"
      const message = recordError(state, err)
      return { sent: false, error: message }
    } finally {
      state.presenceInFlight = false
    }
  }

  const emptyTick = (state: PlatformState): MessengerPlatformTickResult => ({
    platform: state.platform,
    mode: state.mode,
    ran: false,
    accepted: 0,
    rejected: 0,
    appended: 0,
  })

  const runTelegramTick = async (): Promise<MessengerPlatformTickResult> => {
    const state = states.get("telegram") as PlatformState
    const base = emptyTick(state)
    if (!running || state.mode !== "poll" || state.inFlight) return base
    const fetchFn = deps.fetchFn
    const tokenRef = tokenRefOf("telegram")
    if (fetchFn === undefined || tokenRef === undefined) return base
    state.inFlight = true
    try {
      const at = readNow()
      state.lastPollAt = at
      let token: string
      try {
        token = loadTokenFromRef(tokenRef, deps.env)
      } catch (err) {
        const message =
          err instanceof DoriSdkError ? recordError(state, `${err.code}: ${err.message}`) : recordError(state, err)
        return { ...base, ran: true, error: message }
      }
      // The token lives only in this local and in the request URL path.
      const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${telegramOffset}&timeout=0`
      let payload: unknown
      let httpStatus: number
      try {
        const res = await fetchFn(url)
        httpStatus = res.status
        try {
          payload = await res.json()
        } catch {
          payload = undefined
        }
      } catch (err) {
        const message = recordError(state, err, token)
        return { ...base, ran: true, error: message }
      }
      if (httpStatus < 200 || httpStatus >= 300) {
        const detail = payloadErrorText(payload)
        const raw = `telegram getUpdates failed with status ${httpStatus}${detail !== undefined ? `: ${detail}` : ""}`
        const message = recordError(state, raw, token)
        return { ...base, ran: true, error: message }
      }
      if (!isRecord(payload) || payload["ok"] !== true || !Array.isArray(payload["result"])) {
        const detail = payloadErrorText(payload)
        const raw = `telegram getUpdates returned a malformed payload${detail !== undefined ? `: ${detail}` : ""}`
        const message = recordError(state, raw, token)
        return { ...base, ran: true, error: message }
      }
      let accepted = 0
      let rejected = 0
      let appended = 0
      let maxUpdateId: number | undefined
      for (const update of payload["result"]) {
        if (isRecord(update)) {
          const updateId = update["update_id"]
          if (isSafeInteger(updateId) && updateId >= 0) {
            maxUpdateId = maxUpdateId === undefined ? updateId : Math.max(maxUpdateId, updateId)
          }
        }
        const processed = processTelegramUpdate(update, {
          ownerIds: ownerIdsOf("telegram"),
          allowedChatIds: allowedOf("telegram"),
          nowMs: at,
        })
        if (!processed.accepted || processed.message === undefined) {
          rejected += 1
          continue
        }
        accepted += 1
        try {
          const result = appendInbound(doriRoot, processed.message)
          if (result.appended) appended += 1
        } catch (err) {
          const message = recordError(state, err, token)
          return { ...base, ran: true, accepted, rejected, appended, error: message }
        }
      }
      let tickError: string | undefined
      if (maxUpdateId !== undefined && maxUpdateId + 1 > telegramOffset) {
        telegramOffset = maxUpdateId + 1
        try {
          if (deps.telegramOffsetStore !== undefined) {
            deps.telegramOffsetStore.save(telegramOffset)
          } else {
            atomicWriteJson(offsetPath, { offset: telegramOffset })
          }
        } catch (err) {
          tickError = recordError(state, err, token)
        }
      }
      if (tickError === undefined) delete state.lastError
      return {
        ...base,
        ran: true,
        accepted,
        rejected,
        appended,
        ...(tickError !== undefined ? { error: tickError } : {}),
      }
    } catch (err) {
      const message = recordError(state, err)
      return { ...base, ran: true, error: message }
    } finally {
      state.inFlight = false
    }
  }

  const runWatchTick = async (platform: "slack" | "discord"): Promise<MessengerPlatformTickResult> => {
    const state = states.get(platform) as PlatformState
    const base = emptyTick(state)
    if (!running || state.mode !== "watch" || state.inFlight) return base
    const runner = deps.watchRunners?.[platform]
    if (!hasWatchRunner(runner) || runner === undefined) return base
    state.inFlight = true
    try {
      const at = readNow()
      state.lastPollAt = at
      const argv = deps.watchArgv?.[platform]
      const input: MessengerWatchRunInput = { platform, ...(argv !== undefined ? { argv: [...argv] } : {}) }
      let parsed: ParsedWatchOutput
      try {
        const result = await callWatchRunner(runner, input)
        parsed = parseWatchOutput(result)
      } catch (err) {
        const message = recordError(state, err)
        return { ...base, ran: true, error: message }
      }
      const events =
        platform === "slack" ? dedupeSlackEvents(parsed.events) : dedupeDiscordById(parsed.events)
      let accepted = 0
      let rejected = parsed.malformedLines
      let appended = 0
      for (const event of events) {
        const ctx: MessengerProcessContext = {
          ownerIds: ownerIdsOf(platform),
          allowedChatIds: allowedOf(platform),
          nowMs: at,
        }
        const processed =
          platform === "slack" ? processSlackEvent(event, ctx) : processDiscordMessage(event, ctx)
        if (!processed.accepted || processed.message === undefined) {
          rejected += 1
          continue
        }
        accepted += 1
        try {
          const result = appendInbound(doriRoot, processed.message)
          if (result.appended) appended += 1
        } catch (err) {
          const message = recordError(state, err)
          return { ...base, ran: true, accepted, rejected, appended, error: message }
        }
      }
      delete state.lastError
      return { ...base, ran: true, accepted, rejected, appended }
    } catch (err) {
      const message = recordError(state, err)
      return { ...base, ran: true, error: message }
    } finally {
      state.inFlight = false
    }
  }

  const tickPlatform = async (
    platform: MessengerPlatform,
    includePresence: boolean,
  ): Promise<{ tick: MessengerPlatformTickResult; presence?: MessengerPresenceTickResult }> => {
    const state = states.get(platform) as PlatformState
    let tick: MessengerPlatformTickResult
    try {
      if (platform === "telegram") tick = await runTelegramTick()
      else if (state.mode === "watch") tick = await runWatchTick(platform)
      else tick = emptyTick(state)
    } catch (err) {
      const message = recordError(state, err)
      tick = { ...emptyTick(state), error: message }
    }
    const presence = includePresence ? await runPresence(platform) : undefined
    return presence !== undefined ? { tick, presence } : { tick }
  }

  const ingestEvent = (platform: MessengerPlatform, event: unknown): MessengerIngestResult => {
    const state = states.get(platform) as PlatformState
    const ctx: MessengerProcessContext = {
      ownerIds: ownerIdsOf(platform),
      allowedChatIds: allowedOf(platform),
      nowMs: safeNow(),
    }
    let processed: TelegramProcessResult | SlackProcessResult | DiscordProcessResult
    if (platform === "telegram") {
      processed = processTelegramUpdate(event, ctx)
    } else if (platform === "slack") {
      processed = processSlackEvent(event, ctx)
    } else {
      // Accept a raw gateway dispatch ({t:"MESSAGE_CREATE", d:{...}}) as
      // well as the bare message object bridges usually POST.
      const payload =
        isRecord(event) && event["t"] === "MESSAGE_CREATE" && isRecord(event["d"]) ? event["d"] : event
      processed = processDiscordMessage(payload, ctx)
    }
    if (!processed.accepted || processed.message === undefined) {
      return { accepted: false, reason: processed.reason ?? "rejected" }
    }
    try {
      const result = appendInbound(doriRoot, processed.message)
      return { accepted: true, message: processed.message, appended: result.appended }
    } catch (err) {
      const message = recordError(state, err)
      return { accepted: false, reason: "append_failed", error: message }
    }
  }

  const closeLivePort = (closer: unknown): void => {
    if (closer === null || (typeof closer !== "object" && typeof closer !== "function")) return
    const closeFn = (closer as { close?: unknown })["close"]
    if (typeof closeFn !== "function") return
    try {
      ;(closeFn as () => void).call(closer)
    } catch {
      // Closing a live socket is best effort; stop still completes.
    }
  }

  const handle: MessengerLoopsHandle = {
    doriRoot,
    dataDir: resolved.dataDir,
    inboundPath,
    telegramOffsetPath: offsetPath,
    ingest: ingestEvent,
    stop(): void {
      if (!running) return
      running = false
      for (const intervalHandle of intervalHandles.splice(0)) {
        try {
          clearIntervalFn(intervalHandle)
        } catch {
          // Clearing is best effort; stopping still completes.
        }
      }
      // Close live watch sockets (slack socket mode / discord gateway) and
      // presence connections so daemon shutdown does not leak websockets.
      for (const platform of MESSENGER_PLATFORMS) {
        closeLivePort(deps.watchRunners?.[platform])
        closeLivePort(deps.presencePorts?.[platform])
      }
    },
    async tickNow(platform?: MessengerPlatform): Promise<MessengerTickNowResult> {
      if (platform !== undefined && !(MESSENGER_PLATFORMS as readonly string[]).includes(platform)) {
        throw usageError(
          `invalid platform: expected one of ${MESSENGER_PLATFORMS.join(", ")}`,
          `Pass platform as one of ${MESSENGER_PLATFORMS.join(", ")}, or omit it for all platforms.`,
        )
      }
      const out: MessengerTickNowResult = { platforms: {}, presence: {} }
      if (!running) return out
      const targets: MessengerPlatform[] = platform !== undefined ? [platform] : [...MESSENGER_PLATFORMS]
      for (const target of targets) {
        const { tick, presence } = await tickPlatform(target, true)
        out.platforms[target] = tick
        if (presence !== undefined) out.presence[target] = presence
      }
      return out
    },
    status(): MessengerLoopsStatus {
      const platforms = {} as Record<MessengerPlatform, MessengerPlatformLoopStatus>
      for (const platform of MESSENGER_PLATFORMS) {
        const state = states.get(platform) as PlatformState
        platforms[platform] = {
          enabled: state.mode === "poll" || state.mode === "watch",
          mode: state.mode,
          configured: state.configured,
          presence: state.presence,
          ...(state.lastPollAt !== undefined ? { lastPollAt: state.lastPollAt } : {}),
          ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
          ...(platform === "telegram" ? { lastOffset: telegramOffset } : {}),
        }
      }
      return {
        running,
        doriRoot,
        dataDir: resolved.dataDir,
        inboundPath,
        inboundCount: readInboundCount(inboundPath),
        platforms,
      }
    },
  }

  for (const platform of MESSENGER_PLATFORMS) {
    const state = states.get(platform) as PlatformState
    const presenceActive = platform !== "telegram" && hasPresencePort(deps.presencePorts?.[platform])
    if (state.mode === "poll" || state.mode === "watch" || presenceActive) {
      intervalHandles.push(
        setIntervalFn(() => {
          void tickPlatform(platform, true)
        }, pollIntervalMs),
      )
    }
  }
  // Presence on start for every platform with a port (slack/discord only;
  // telegram has no presence builder and stays "unsupported").
  for (const platform of MESSENGER_PLATFORMS) {
    if (platform !== "telegram" && hasPresencePort(deps.presencePorts?.[platform])) {
      void runPresence(platform)
    }
  }

  return handle
}

// ---------------------------------------------------------------------------
// Daemon route (integrator wires this into src/daemon/server.ts, which keeps
// its loopback guards; undefined means not my route and the caller falls
// through, mirroring handleDoriDaemonRoute in dori-timers.ts)
// ---------------------------------------------------------------------------

export const MESSENGER_STATUS_PATH = "/messenger/status"

export type MessengerLoopsStatusSource =
  | MessengerLoopsStatus
  | (() => MessengerLoopsStatus)
  | { status(): MessengerLoopsStatus }

export interface MessengerDaemonRouteContext {
  /** Live loops handle. Its status() body carries doriRoot/dataDir/inboundPath. */
  handle?: MessengerLoopsHandle | null
  /** Alternative status source when no handle is threaded through. */
  loopsStatus?: MessengerLoopsStatusSource
  /** Parsed JSON body for the POST /messenger/inbound/<platform> route. */
  body?: unknown
  /** Shared webhook secret the bridge must present. Empty/absent disables
   * the check (loopback bind is then the boundary); the daemon reads it
   * from OMO_MESSENGER_WEBHOOK_SECRET by default. */
  webhookSecret?: string
  /** Secret presented by the caller (x-omo-webhook-secret header). */
  providedSecret?: string
}

export interface MessengerDaemonRouteResult {
  status: number
  body: unknown
}

function normalizeMessengerRoutePath(path: string): string {
  const withoutQuery = (typeof path === "string" ? path : "").split("?")[0] ?? ""
  return withoutQuery.length > 1 && withoutQuery.endsWith("/") ? withoutQuery.slice(0, -1) : withoutQuery
}

function secretMatches(provided: string | undefined, expected: string): boolean {
  if (provided === undefined || provided === "") return false
  const providedBytes = Buffer.from(provided, "utf8")
  const expectedBytes = Buffer.from(expected, "utf8")
  if (providedBytes.length !== expectedBytes.length) return false
  try {
    return timingSafeEqual(providedBytes, expectedBytes)
  } catch {
    return false
  }
}

const MESSENGER_INBOUND_PATH = /^\/messenger\/inbound\/(telegram|slack|discord)$/

function handleMessengerInboundRoute(
  platform: MessengerPlatform,
  method: string,
  ctx: MessengerDaemonRouteContext,
): MessengerDaemonRouteResult {
  if (method !== "POST") return { status: 405, body: { error: "method not allowed" } }
  const expectedSecret = typeof ctx.webhookSecret === "string" ? ctx.webhookSecret : ""
  if (expectedSecret !== "" && !secretMatches(ctx.providedSecret, expectedSecret)) {
    return { status: 401, body: { error: "unauthorized" } }
  }
  const body = ctx.body
  if (!isRecord(body)) return { status: 400, body: { error: "body must be a JSON object" } }
  // Slack Events API URL verification handshake.
  if (platform === "slack" && body["type"] === "url_verification" && typeof body["challenge"] === "string") {
    return { status: 200, body: { challenge: body["challenge"] } }
  }
  // Slack wraps the event in an envelope when POSTed directly by Slack.
  const event =
    platform === "slack" && body["type"] === "event_callback" && isRecord(body["event"]) ? body["event"] : body
  const handle = ctx.handle
  if (handle === undefined || handle === null || typeof handle.ingest !== "function") {
    return { status: 503, body: { error: "messenger loops not running" } }
  }
  const result = handle.ingest(platform, event)
  return {
    status: 200,
    body: {
      accepted: result.accepted,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(result.message !== undefined ? { id: result.message.id, appended: result.appended ?? false } : {}),
    },
  }
}

function resolveLoopsStatusValue(ctx: MessengerDaemonRouteContext): MessengerLoopsStatus | undefined {
  const handle = ctx.handle
  if (handle !== undefined && handle !== null && typeof handle.status === "function") {
    return handle.status()
  }
  const source = ctx.loopsStatus
  if (source === undefined || source === null) return undefined
  if (typeof source === "function") return source()
  if (typeof source === "object" && "status" in source && typeof source.status === "function") {
    return source.status()
  }
  if (typeof source === "object" && "running" in source) return source
  return undefined
}

function absentMessengerPlatformStatus(platform: MessengerPlatform): MessengerPlatformLoopStatus {
  return {
    enabled: false,
    mode: "not_configured",
    configured: false,
    presence: platform === "telegram" ? "unsupported" : "not_configured",
  }
}

/**
 * Handles GET /messenger/status and POST /messenger/inbound/<platform>
 * (the external-bridge ingress: the JSON body is the platform event shape
 * the pure processors expect, owner/chat gates apply, accepted messages
 * append to inbound.jsonl; when a webhook secret is configured the caller
 * must present it in x-omo-webhook-secret). With a live handle (or
 * loopsStatus source)
 * the body is that status() value unchanged, including doriRoot, dataDir and
 * inboundPath. Without one the body is the honest not-running shape matching
 * MessengerLoopsStatus minus the paths: running false, every platform
 * disabled/not_configured, inboundCount 0, and no doriRoot/dataDir/inboundPath
 * keys. Known path with a non-GET method gives the server.ts 405 shape
 * { error: "method not allowed" }; any other path returns undefined.
 *
 * Signature: handleMessengerDaemonRoute(path, method, ctx)
 * Integrator wiring in server.ts handleRequest (no body parsing needed):
 *   const routed = handleMessengerDaemonRoute(path, method, { handle: messengerLoops ?? null })
 *   if (routed !== undefined) return jsonResponse(routed.body, routed.status)
 */
export function handleMessengerDaemonRoute(
  path: string,
  method: string,
  ctx: MessengerDaemonRouteContext = {},
): MessengerDaemonRouteResult | undefined {
  const normalizedPath = normalizeMessengerRoutePath(path)
  const normalizedMethodEarly = typeof method === "string" ? method.toUpperCase() : ""
  const inboundMatch = MESSENGER_INBOUND_PATH.exec(normalizedPath)
  if (inboundMatch !== null) {
    const platform = inboundMatch[1] as MessengerPlatform
    try {
      return handleMessengerInboundRoute(platform, normalizedMethodEarly, ctx)
    } catch (error) {
      if (error instanceof DoriSdkError && error.kind === "usage") {
        return { status: 400, body: { error: errorText(error) } }
      }
      return { status: 500, body: { error: errorText(error) } }
    }
  }
  if (normalizedPath !== MESSENGER_STATUS_PATH) return undefined
  const normalizedMethod = typeof method === "string" ? method.toUpperCase() : ""
  if (normalizedMethod !== "GET") return { status: 405, body: { error: "method not allowed" } }
  try {
    const statusValue = resolveLoopsStatusValue(ctx)
    if (statusValue !== undefined) return { status: 200, body: statusValue }
    const platforms = {} as Record<MessengerPlatform, MessengerPlatformLoopStatus>
    for (const platform of MESSENGER_PLATFORMS) {
      platforms[platform] = absentMessengerPlatformStatus(platform)
    }
    return { status: 200, body: { running: false, platforms, inboundCount: 0 } }
  } catch (error) {
    if (error instanceof DoriSdkError && error.kind === "usage") {
      return { status: 400, body: { error: errorText(error) } }
    }
    return { status: 500, body: { error: errorText(error) } }
  }
}
