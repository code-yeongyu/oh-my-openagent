// dori-messenger (DORI-COMPAT-PLAN 2.2 dori-messenger row, 2.4 messenger
// collapse row, 2.6 messenger rows, 3.5 W4a, 6 R4, 7 W4a exit).
// One dispatch tool for every platform (messenger_send {platform, op, ...})
// plus messenger_status and messenger_transcribe. No network by default:
// outbound delivery goes through injected MessengerTransportPort ports.
// Without a configured transport for a platform, messenger_send refuses
// with transport_not_configured naming the platform; it never pretends a
// message was sent. If deps.fetchFn is supplied, compact fetch adapters
// (createFetchMessengerTransport) are built per platform as defaults and
// explicit transports still win. The shipped plugin wires
// createArgvSttRunner() as the default sttRunner (shell-free spawnSync of
// the configured sttArgv); a bare createDoriMessengerFeature() without a
// runner still refuses stt_not_configured. Inbound and presence loops are
// daemon surfaces (plan 2.6), not this microlith.
//
// Config shape (ctx.config, durableConfig["dori-messenger"], refs only):
//   {
//     platforms: {
//       telegram: { tokenRef?: string, ownerIds?: string[], channels?: string[] },
//       slack:    { tokenRef?: string, ownerIds?: string[], channels?: string[] },
//       discord:  { tokenRef?: string, ownerIds?: string[], channels?: string[] },
//     },
//     sttArgv?: string[],
//   }
// tokenRef is a messenger-token ref (env:NAME or file:<path>), never a
// literal token value. deps.tokenRefs[platform] overrides the config ref.
// deps.config (unknown) is parsed through the same parser and wins over
// ctx.config when supplied. Token values are loaded only at the send
// boundary via loadTokenFromRef and passed only to the transport port;
// they never appear in results, logs, or argv built by this file.
//
// Op validity matrix (enforced in-handler; unknown ops refuse naming the
// valid ops for the platform):
//   telegram: post, edit, upload, thread, topic
//   slack:    post, edit, upload, thread, topic, draft, presence
//   discord:  post, edit, upload, thread, topic, presence
// draft is slack-only in v1 and presence is slack/discord-only; telegram
// typing/presence and discord drafts have no REST delivery path here.
//
// Op argument contract:
//   post:    text required.
//   edit:    text required, threadRef required (the message/thread ref to
//            edit; transports map it to their native message id field).
//   upload:  filePath required (regular file, stat-checked here; the
//            transport reads the file), text optional caption.
//   thread:  text required, threadRef required (existing thread/message
//            to post into).
//   topic:   text required (the new topic text), threadRef optional.
//   draft:   text required.
//   presence: text optional (platform presence text, e.g. active/away).
// Any text (and threadRef) containing the dollar-paren shell substitution
// sequence refuses with shell_substitution_refused. Newlines, tabs, and
// carriage returns are allowed in text; other C0 control characters and
// DEL refuse with control_characters_refused.
//
// Channel gate: channel is required and must be known for the platform,
// where known means listed in platforms.<p>.channels OR already present
// as channel/threadRef in the thread ledger for that platform. Unknown
// channels refuse with unknown_channel.
//
// Ledger: successful sends append {platform, channel, op, at, messageId?,
// threadRef?} to dori/messenger/thread-ledger.json (atomicWriteJson,
// at is the ISO time from deps.now). Text, tokens, and file paths are
// never stored. messenger_send never writes inbound.jsonl; that file is
// the daemon inbound surface (plan 2.6) and stays reserved here.
//
// Transcribe: messenger_transcribe pipes a regular file to speech-to-text
// through deps.sttRunner, an argv-only port (no shell is ever built here).
// argv comes from config sttArgv with {file} and {language} placeholders
// substituted as single argv elements; a missing {file} appends the file
// path last, and a language without a {language} placeholder appends
// --language <lang>. The runner may be a function
// (input: {argv, filePath, language?}) or an object
// { run(argv, inputPath, language?) }. Runner absent refuses with
// stt_not_configured; empty or whitespace stdout refuses with
// empty_transcript.

import { spawnSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { basename, join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { DoriSdkError, atomicWriteJson, readJsonSafe } from "../kernel/dori-helpers.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  configuredRefStatus,
  isLiteralTokenLike,
  loadTokenFromRef,
} from "./messenger-token.ts"

export const MESSENGER_PLATFORMS = ["telegram", "slack", "discord"] as const
export type MessengerPlatform = (typeof MESSENGER_PLATFORMS)[number]

export const MESSENGER_OPS = ["post", "edit", "upload", "thread", "topic", "draft", "presence"] as const
export type MessengerOp = (typeof MESSENGER_OPS)[number]

export const MESSENGER_OPS_PER_PLATFORM: Record<MessengerPlatform, readonly MessengerOp[]> = {
  telegram: ["post", "edit", "upload", "thread", "topic"],
  slack: ["post", "edit", "upload", "thread", "topic", "draft", "presence"],
  discord: ["post", "edit", "upload", "thread", "topic", "presence"],
}

export const MESSENGER_TOOL_NAMES = ["messenger_send", "messenger_status", "messenger_transcribe"] as const
export const LANE_REGISTRY_SERVICE_KEY = "lane-registry"
export const MESSENGER_SERVICE_KEY = "messenger"
export const THREAD_LEDGER_SERVICE_KEY = "thread-ledger"

export interface MessengerTransportSendInput {
  platform: MessengerPlatform
  op: MessengerOp
  channel: string
  text?: string
  threadRef?: string
  /** Upload source path; the transport reads the file. Never a token. */
  filePath?: string
  /** Loaded token value. Transport boundary only: never log or return it. */
  token: string
}

export interface MessengerTransportSendResult {
  ok: boolean
  messageId?: string
  error?: string
  status?: number
}

export type MessengerTransportSendFn = (
  input: MessengerTransportSendInput,
) => Promise<MessengerTransportSendResult> | MessengerTransportSendResult

/** Per-platform outbound port. Implementations deliver via their platform
 * API using input.token (header, bot URL path, or stdin per platform
 * design) and must not echo the token in errors they return. */
export interface MessengerTransportPort {
  send(input: MessengerTransportSendInput): Promise<MessengerTransportSendResult> | MessengerTransportSendResult
}

export type MessengerTransport = MessengerTransportPort | MessengerTransportSendFn

export interface SttRunInput {
  argv: string[]
  filePath: string
  language?: string
}

export interface SttRunResult {
  stdout: string
  stderr?: string
  status?: number
  error?: string
}

export type SttRunnerFn = (input: SttRunInput) => Promise<SttRunResult | string> | SttRunResult | string

export interface SttRunnerPortObject {
  run(argv: string[], inputPath: string, language?: string): Promise<SttRunResult | string> | SttRunResult | string
}

export type SttRunnerPort = SttRunnerFn | SttRunnerPortObject

export const DEFAULT_STT_TIMEOUT_MS = 300_000
export const DEFAULT_STT_MAX_BUFFER_BYTES = 10 * 1024 * 1024

export interface ArgvSttRunnerDeps {
  /** spawnSync seam for tests; defaults to node:child_process spawnSync. */
  spawnSyncFn?: typeof spawnSync
  /** Kill the STT process after this many milliseconds. Default 300000. */
  timeoutMs?: number
  /** Max stdout+stderr buffering before the process is killed. Default 10 MiB. */
  maxBuffer?: number
}

/**
 * Default shell-free STT runner: executes the configured sttArgv directly
 * (spawnSync, shell:false, argv elements passed through untouched) and
 * returns stdout/stderr/status. An empty argv, a non-string or NUL-bearing
 * element, or a process that cannot start returns an error result instead
 * of throwing. Error text names only the executable basename slot the
 * operator configured, never file contents or transcript text.
 */
export function createArgvSttRunner(deps: ArgvSttRunnerDeps = {}): SttRunnerPortObject {
  const spawnFn = deps.spawnSyncFn ?? spawnSync
  const timeoutMs = deps.timeoutMs ?? DEFAULT_STT_TIMEOUT_MS
  const maxBuffer = deps.maxBuffer ?? DEFAULT_STT_MAX_BUFFER_BYTES
  return {
    run(argv: string[], _inputPath: string, _language?: string): SttRunResult {
      void _inputPath
      void _language
      if (!Array.isArray(argv) || argv.length === 0 || argv.some((entry) => typeof entry !== "string" || entry === "" || entry.includes("\0"))) {
        return { stdout: "", error: "stt argv is empty or contains an invalid element" }
      }
      const binary = argv[0] as string
      const args = argv.slice(1)
      let spawned: ReturnType<typeof spawnSync>
      try {
        spawned = spawnFn(binary, args, { shell: false, timeout: timeoutMs, maxBuffer, encoding: "utf8" })
      } catch (err) {
        return { stdout: "", error: `stt runner failed to start: ${errorText(err).replace(/\s+/g, " ").trim().slice(0, 200)}` }
      }
      const spawnError = spawned.error
      if (spawnError !== undefined && spawnError !== null) {
        const code = (spawnError as { code?: unknown })["code"]
        const detail =
          typeof code === "string" && code !== ""
            ? `stt executable could not start (${code.replace(/\s+/g, " ").trim().slice(0, 64)})`
            : "stt executable could not start"
        return { stdout: "", stderr: typeof spawned.stderr === "string" ? spawned.stderr : "", error: detail }
      }
      return {
        stdout: typeof spawned.stdout === "string" ? spawned.stdout : "",
        stderr: typeof spawned.stderr === "string" ? spawned.stderr : "",
        status: typeof spawned.status === "number" ? spawned.status : 1,
      }
    },
  }
}

export interface DoriMessengerFeatureDeps {
  transports?: Partial<Record<MessengerPlatform, MessengerTransport>>
  tokenRefs?: Partial<Record<MessengerPlatform, string>>
  env?: NodeJS.ProcessEnv
  config?: unknown
  sttRunner?: SttRunnerPort
  fetchFn?: typeof fetch
  now?: () => number
}

export interface DoriMessengerPlatformConfig {
  tokenRef?: string
  ownerIds?: string[]
  channels?: string[]
}

export interface DoriMessengerConfig {
  platforms?: Partial<Record<MessengerPlatform, DoriMessengerPlatformConfig>>
  sttArgv?: string[]
}

export interface ThreadLedgerEntry {
  platform: MessengerPlatform
  channel: string
  op: MessengerOp
  /** ISO timestamp from the injected now clock. */
  at: string
  messageId?: string
  threadRef?: string
}

export interface DoriMessengerPlatformStatus {
  platform: MessengerPlatform
  configured: boolean
  tokenRefKind: "env" | "file" | null
  tokenRefInvalid: boolean
  transportPresent: boolean
  channels: string[]
  ownerIdCount: number
  ledgerCount: number
}

export interface DoriMessengerService {
  dataDir: string
  ledgerPath: string
  inboundPath: string
  readLedger(): ThreadLedgerEntry[]
  ledgerCount(platform?: MessengerPlatform): number
  getStatus(platform?: MessengerPlatform): Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim() !== "") {
      const trimmed = entry.trim()
      if (!out.includes(trimmed)) out.push(trimmed)
    } else if (typeof entry === "number" && Number.isFinite(entry)) {
      const text = String(entry)
      if (!out.includes(text)) out.push(text)
    }
  }
  return out.length > 0 ? out : []
}

function parsePlatformConfig(value: unknown): DoriMessengerPlatformConfig {
  if (!isRecord(value)) return {}
  const out: DoriMessengerPlatformConfig = {}
  const tokenRef = trimmedString(value["tokenRef"])
  if (tokenRef !== undefined) out.tokenRef = tokenRef
  const ownerIds = stringList(value["ownerIds"])
  if (ownerIds !== undefined) out.ownerIds = ownerIds
  const channels = stringList(value["channels"])
  if (channels !== undefined) out.channels = channels
  return out
}

export function parseDoriMessengerConfig(input: unknown): DoriMessengerConfig {
  const root: unknown =
    isRecord(input) && !isRecord(input["platforms"]) && isRecord(input["dori-messenger"])
      ? input["dori-messenger"]
      : input
  if (!isRecord(root)) return {}
  const out: DoriMessengerConfig = {}
  const platformsRaw = root["platforms"]
  if (isRecord(platformsRaw)) {
    const platforms: Partial<Record<MessengerPlatform, DoriMessengerPlatformConfig>> = {}
    for (const platform of MESSENGER_PLATFORMS) {
      if (platform in platformsRaw) platforms[platform] = parsePlatformConfig(platformsRaw[platform])
    }
    out.platforms = platforms
  }
  const sttRaw = root["sttArgv"]
  if (Array.isArray(sttRaw)) {
    const argv = sttRaw.filter((entry): entry is string => typeof entry === "string")
    if (argv.length > 0) out.sttArgv = argv
  }
  return out
}

function isMessengerPlatform(value: unknown): value is MessengerPlatform {
  return typeof value === "string" && (MESSENGER_PLATFORMS as readonly string[]).includes(value)
}

function isMessengerOp(value: unknown): value is MessengerOp {
  return typeof value === "string" && (MESSENGER_OPS as readonly string[]).includes(value)
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function scrub(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret !== "") out = out.split(secret).join("<redacted>")
  }
  return out
}

function refusal(fields: Record<string, unknown>): Record<string, unknown> {
  return { ok: false, ...fields }
}

function usageRefusal(
  error: string,
  code: string,
  hint: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return refusal({ error, kind: "usage", code, hint, retryable: false, ...(extra ?? {}) })
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

function textLikeProblem(field: string, value: string): Record<string, unknown> | undefined {
  if (value.includes("$(")) {
    return usageRefusal(
      `${field} contains a shell substitution sequence, which messenger_send refuses`,
      "shell_substitution_refused",
      `Remove the dollar-paren sequence from ${field} and retry; text is never run through a shell.`,
      { field },
    )
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    return usageRefusal(
      `${field} contains control characters, which messenger_send refuses`,
      "control_characters_refused",
      `Remove control characters from ${field} (newlines and tabs are allowed) and retry.`,
      { field },
    )
  }
  return undefined
}

function regularFileProblem(filePath: string, codes: { missing: string; notRegular: string }): { code: string; error: string; hint: string; kind: string } | undefined {
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(filePath)
  } catch {
    return {
      code: codes.missing,
      error: `file not found: ${filePath}`,
      hint: "Pass the path of an existing regular file.",
      kind: "not_found",
    }
  }
  if (!stat.isFile()) {
    return {
      code: codes.notRegular,
      error: `path is not a regular file: ${filePath}`,
      hint: "Pass a regular file path; directories refuse.",
      kind: "wrong_state",
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Fetch-adapter default transports (used only when deps.fetchFn is given)
// ---------------------------------------------------------------------------

async function readResponseJson(res: Response): Promise<unknown> {
  try {
    return await res.json()
  } catch {
    return undefined
  }
}

function payloadMessageId(payload: unknown, platform: MessengerPlatform): string | undefined {
  if (!isRecord(payload)) return undefined
  if (platform === "telegram") {
    const result = payload["result"]
    if (isRecord(result)) {
      const id = result["message_id"]
      if (typeof id === "number" || (typeof id === "string" && id !== "")) return String(id)
    }
    return undefined
  }
  for (const key of ["ts", "id", "message_id"]) {
    const value = payload[key]
    if (typeof value === "number" || (typeof value === "string" && value !== "")) return String(value)
  }
  return undefined
}

function payloadError(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined
  if (typeof payload["error"] === "string" && payload["error"] !== "") return payload["error"]
  const description = payload["description"]
  if (typeof description === "string" && description !== "") return description
  return undefined
}

function numericRef(value: string | undefined): number | undefined {
  if (value === undefined || !/^-?\d+$/.test(value)) return undefined
  const parsed = Number.parseInt(value, 10)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

export function createFetchMessengerTransport(platform: MessengerPlatform, fetchFn: typeof fetch): MessengerTransportPort {
  const postJson = async (
    url: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<{ status: number; payload: unknown }> => {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body ?? {}),
    })
    return { status: res.status, payload: await readResponseJson(res) }
  }

  const finish = (status: number, payload: unknown): MessengerTransportSendResult => {
    const apiError = payloadError(payload)
    const slackFailed = platform === "slack" && isRecord(payload) && payload["ok"] === false
    if (status < 200 || status >= 300 || slackFailed) {
      return { ok: false, status, error: apiError ?? `${platform} API failed with status ${status}` }
    }
    const messageId = payloadMessageId(payload, platform)
    return { ok: true, status, ...(messageId !== undefined ? { messageId } : {}) }
  }

  const unsupported = (op: MessengerOp): MessengerTransportSendResult => ({
    ok: false,
    error: `fetch transport does not implement ${op} for ${platform}; inject a MessengerTransportPort for this op`,
  })

  return {
    async send(input: MessengerTransportSendInput): Promise<MessengerTransportSendResult> {
      const { op, channel, text, threadRef, filePath, token } = input
      try {
        if (platform === "telegram") {
          const base = `https://api.telegram.org/bot${token}`
          if (op === "upload") {
            if (filePath === undefined) return { ok: false, error: "telegram upload requires filePath" }
            const form = new FormData()
            form.append("chat_id", channel)
            if (text !== undefined) form.append("caption", text)
            form.append("document", new Blob([new Uint8Array(readFileSync(filePath))]), basename(filePath))
            const res = await fetchFn(`${base}/sendDocument`, { method: "POST", body: form })
            return finish(res.status, await readResponseJson(res))
          }
          if (op === "edit") {
            const messageId = numericRef(threadRef)
            if (messageId === undefined) return { ok: false, error: "telegram edit requires a numeric threadRef message id" }
            const { status, payload } = await postJson(`${base}/editMessageText`, {}, { chat_id: channel, message_id: messageId, text: text ?? "" })
            return finish(status, payload)
          }
          if (op === "topic") {
            const threadId = numericRef(threadRef)
            if (threadId === undefined) return { ok: false, error: "telegram topic requires a numeric threadRef topic id" }
            const { status, payload } = await postJson(`${base}/sendMessage`, {}, { chat_id: channel, message_thread_id: threadId, text: text ?? "" })
            return finish(status, payload)
          }
          if (op === "post" || op === "thread") {
            const body: Record<string, unknown> = { chat_id: channel, text: text ?? "" }
            const threadId = numericRef(threadRef)
            if (threadId !== undefined) body["message_thread_id"] = threadId
            const { status, payload } = await postJson(`${base}/sendMessage`, {}, body)
            return finish(status, payload)
          }
          return unsupported(op)
        }
        if (platform === "slack") {
          const headers = { authorization: `Bearer ${token}` }
          const call = async (method: string, body: Record<string, unknown>): Promise<MessengerTransportSendResult> => {
            const { status, payload } = await postJson(`https://slack.com/api/${method}`, headers, body)
            return finish(status, payload)
          }
          if (op === "post") return await call("chat.postMessage", { channel, text: text ?? "" })
          if (op === "thread") return await call("chat.postMessage", { channel, text: text ?? "", thread_ts: threadRef ?? "" })
          if (op === "edit") {
            if (threadRef === undefined) return { ok: false, error: "slack edit requires threadRef" }
            return await call("chat.update", { channel, ts: threadRef, text: text ?? "" })
          }
          if (op === "topic") return await call("conversations.setTopic", { channel_id: channel, topic: text ?? "" })
          if (op === "presence") {
            const presence = text !== undefined && text.trim().toLowerCase() === "away" ? "away" : "active"
            return await call("users.setPresence", { presence })
          }
          return unsupported(op)
        }
        // discord
        const headers = { authorization: `Bot ${token}` }
        const channelUrl = `https://discord.com/api/v10/channels/${encodeURIComponent(channel)}`
        if (op === "post" || op === "thread") {
          const { status, payload } = await postJson(`${channelUrl}/messages`, headers, { content: text ?? "" })
          return finish(status, payload)
        }
        if (op === "edit") {
          if (threadRef === undefined) return { ok: false, error: "discord edit requires threadRef message id" }
          const res = await fetchFn(`${channelUrl}/messages/${encodeURIComponent(threadRef)}`, {
            method: "PATCH",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify({ content: text ?? "" }),
          })
          return finish(res.status, await readResponseJson(res))
        }
        if (op === "topic") {
          const res = await fetchFn(channelUrl, {
            method: "PATCH",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify({ topic: text ?? "" }),
          })
          return finish(res.status, await readResponseJson(res))
        }
        if (op === "upload") {
          if (filePath === undefined) return { ok: false, error: "discord upload requires filePath" }
          const form = new FormData()
          if (text !== undefined) form.append("content", text)
          form.append("files[0]", new Blob([new Uint8Array(readFileSync(filePath))]), basename(filePath))
          const res = await fetchFn(`${channelUrl}/messages`, {
            method: "POST",
            headers,
            body: form,
          })
          return finish(res.status, await readResponseJson(res))
        }
        return unsupported(op)
      } catch (err) {
        return { ok: false, error: scrub(errorText(err), [input.token]) }
      }
    },
  }
}

export function createFetchMessengerTransports(fetchFn: typeof fetch): Partial<Record<MessengerPlatform, MessengerTransportPort>> {
  const out: Partial<Record<MessengerPlatform, MessengerTransportPort>> = {}
  for (const platform of MESSENGER_PLATFORMS) out[platform] = createFetchMessengerTransport(platform, fetchFn)
  return out
}

// ---------------------------------------------------------------------------
// Microlith
// ---------------------------------------------------------------------------

export function createDoriMessengerFeature(deps: DoriMessengerFeatureDeps = {}): MicroFeature<DoriMessengerConfig> {
  const nowOf = (): number => (deps.now ?? Date.now)()
  const envOf = (): NodeJS.ProcessEnv => deps.env ?? process.env
  const fetchTransports: Partial<Record<MessengerPlatform, MessengerTransportPort>> =
    deps.fetchFn !== undefined ? createFetchMessengerTransports(deps.fetchFn) : {}

  return defineFeature<DoriMessengerConfig>({
    name: "dori-messenger",
    apiVersion: 1,
    provides: ["messenger", "thread-ledger"],
    requires: ["lane-registry"],
    configSchema: { parse: parseDoriMessengerConfig },
    claims: { tools: [...MESSENGER_TOOL_NAMES] },
    init(ctx: FeatureContext<DoriMessengerConfig>) {
      const config: DoriMessengerConfig = parseDoriMessengerConfig(deps.config ?? ctx.config ?? {})
      const baseDir = join(ctx.paths?.dataDir ?? "", "dori", "messenger")
      const ledgerPath = join(baseDir, "thread-ledger.json")
      const inboundPath = join(baseDir, "inbound.jsonl")

      const platformConfigOf = (platform: MessengerPlatform): DoriMessengerPlatformConfig =>
        config.platforms?.[platform] ?? {}

      const tokenRefOf = (platform: MessengerPlatform): string | undefined =>
        trimmedString(deps.tokenRefs?.[platform]) ?? platformConfigOf(platform).tokenRef

      const transportOf = (platform: MessengerPlatform): MessengerTransport | undefined =>
        deps.transports?.[platform] ?? fetchTransports[platform]

      const hasTransport = (platform: MessengerPlatform): boolean => {
        const transport = transportOf(platform)
        if (transport === undefined || transport === null) return false
        if (typeof transport === "function") return true
        return typeof (transport as MessengerTransportPort).send === "function"
      }

      const callTransport = async (
        platform: MessengerPlatform,
        input: MessengerTransportSendInput,
      ): Promise<MessengerTransportSendResult> => {
        const transport = transportOf(platform)
        if (transport === undefined || transport === null) {
          return { ok: false, error: `transport not configured for platform ${platform}` }
        }
        if (typeof transport === "function") return await transport(input)
        if (typeof transport.send === "function") return await transport.send(input)
        return { ok: false, error: `transport not configured for platform ${platform}: port has no send function` }
      }

      const readLedger = (): ThreadLedgerEntry[] => {
        const raw: unknown = readJsonSafe<unknown>(ledgerPath)
        if (!Array.isArray(raw)) return []
        const out: ThreadLedgerEntry[] = []
        for (const entry of raw) {
          if (!isRecord(entry)) continue
          if (!isMessengerPlatform(entry["platform"])) continue
          if (typeof entry["channel"] !== "string" || entry["channel"] === "") continue
          if (!isMessengerOp(entry["op"])) continue
          if (typeof entry["at"] !== "string" || entry["at"] === "") continue
          out.push({
            platform: entry["platform"],
            channel: entry["channel"],
            op: entry["op"],
            at: entry["at"],
            ...(typeof entry["messageId"] === "string" && entry["messageId"] !== "" ? { messageId: entry["messageId"] } : {}),
            ...(typeof entry["threadRef"] === "string" && entry["threadRef"] !== "" ? { threadRef: entry["threadRef"] } : {}),
          })
        }
        return out
      }

      const knownChannelsOf = (platform: MessengerPlatform): string[] => {
        const known: string[] = []
        const add = (value: string): void => {
          if (value !== "" && !known.includes(value)) known.push(value)
        }
        for (const channel of platformConfigOf(platform).channels ?? []) add(channel)
        for (const entry of readLedger()) {
          if (entry.platform !== platform) continue
          add(entry.channel)
          if (entry.threadRef !== undefined) add(entry.threadRef)
        }
        return known
      }

      const statusOf = (platform: MessengerPlatform): DoriMessengerPlatformStatus => {
        const platformConfig = platformConfigOf(platform)
        const ref = tokenRefOf(platform)
        let configured = false
        let tokenRefKind: "env" | "file" | null = null
        let tokenRefInvalid = false
        if (ref !== undefined) {
          const row = configuredRefStatus([ref], envOf())[0]
          if (row !== undefined) {
            configured = row.configured
            tokenRefKind = row.kind
            tokenRefInvalid = row.invalid === true
          }
        } else {
          tokenRefInvalid = false
        }
        return {
          platform,
          configured,
          tokenRefKind,
          tokenRefInvalid,
          transportPresent: hasTransport(platform),
          channels: [...(platformConfig.channels ?? [])],
          ownerIdCount: (platformConfig.ownerIds ?? []).length,
          ledgerCount: readLedger().filter((entry) => entry.platform === platform).length,
        }
      }

      const statusResult = (platform?: MessengerPlatform): Record<string, unknown> => {
        const requested = platform !== undefined ? [platform] : [...MESSENGER_PLATFORMS]
        const platforms: Record<string, DoriMessengerPlatformStatus> = {}
        for (const entry of requested) platforms[entry] = statusOf(entry)
        return {
          ok: true,
          platforms,
          laneRegistryPresent: ctx.services?.has(LANE_REGISTRY_SERVICE_KEY) === true,
          sttRunnerPresent: deps.sttRunner !== undefined && deps.sttRunner !== null,
          ledgerPath,
        }
      }

      const service: DoriMessengerService = {
        dataDir: baseDir,
        ledgerPath,
        inboundPath,
        readLedger,
        ledgerCount: (platform?: MessengerPlatform): number =>
          platform === undefined ? readLedger().length : readLedger().filter((entry) => entry.platform === platform).length,
        getStatus: (platform?: MessengerPlatform): Record<string, unknown> => statusResult(platform),
      }
      if (ctx.services !== undefined && typeof ctx.services.set === "function") {
        ctx.services.set(MESSENGER_SERVICE_KEY, service)
        ctx.services.set(THREAD_LEDGER_SERVICE_KEY, service)
      }

      const appendLedger = (entry: ThreadLedgerEntry): { written: boolean; error?: string } => {
        try {
          const entries = readLedger()
          entries.push(entry)
          atomicWriteJson(ledgerPath, entries)
          return { written: true }
        } catch (err) {
          return { written: false, error: errorText(err) }
        }
      }

      // --- messenger_send --------------------------------------------------------

      const messengerSend = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const platformRaw = args["platform"]
        if (!isMessengerPlatform(platformRaw)) {
          return usageRefusal(
            `invalid platform: expected one of ${MESSENGER_PLATFORMS.join(", ")}`,
            "invalid_platform",
            `Pass platform as one of ${MESSENGER_PLATFORMS.join(", ")}.`,
            { validPlatforms: [...MESSENGER_PLATFORMS] },
          )
        }
        const platform: MessengerPlatform = platformRaw
        const validOps = MESSENGER_OPS_PER_PLATFORM[platform]

        const opRaw = args["op"]
        if (!isMessengerOp(opRaw) || !validOps.includes(opRaw)) {
          return usageRefusal(
            `invalid op for platform ${platform}: valid ops are ${validOps.join(", ")}`,
            "invalid_op",
            `Pass op as one of ${validOps.join(", ")} for ${platform}.`,
            {
              platform,
              ...(typeof opRaw === "string" && opRaw.length <= 64 ? { op: opRaw } : {}),
              validOps: [...validOps],
            },
          )
        }
        const op: MessengerOp = opRaw

        let text: string | undefined
        const textRaw = args["text"]
        if (textRaw !== undefined) {
          if (typeof textRaw !== "string") {
            return usageRefusal("text must be a string", "text_invalid", "Pass text as a string.", { platform, field: "text" })
          }
          const problem = textLikeProblem("text", textRaw)
          if (problem !== undefined) return { ...problem, platform }
          text = textRaw
        }

        let threadRef: string | undefined
        const threadRefRaw = args["threadRef"]
        if (threadRefRaw !== undefined) {
          const parsed = trimmedString(threadRefRaw)
          if (parsed === undefined) {
            return usageRefusal("threadRef must be a non-empty string when given", "thread_ref_invalid", "Pass threadRef as a non-empty string.", { platform, field: "threadRef" })
          }
          const problem = textLikeProblem("threadRef", parsed)
          if (problem !== undefined) return { ...problem, platform }
          if (/\s/.test(parsed)) {
            return usageRefusal("threadRef must not contain whitespace", "thread_ref_invalid", "Pass a thread or message ref without whitespace.", { platform, field: "threadRef" })
          }
          threadRef = parsed
        }

        const channel = trimmedString(args["channel"])
        if (channel === undefined) {
          return usageRefusal("channel is required and must be a non-empty string", "channel_required", "Pass channel as a configured channel name or id for the platform.", { platform })
        }
        if (/[\s\u0000-\u001f\u007f]/.test(channel)) {
          return usageRefusal("channel must not contain whitespace or control characters", "invalid_channel", "Pass a channel name or id without whitespace.", { platform, channel })
        }
        const knownChannels = knownChannelsOf(platform)
        if (!knownChannels.includes(channel)) {
          return refusal({
            error: `unknown channel for platform ${platform}: ${channel}`,
            kind: "usage",
            code: "unknown_channel",
            hint: `Configure platforms.${platform}.channels with ${channel} or pass a ledger-known channel.`,
            retryable: false,
            platform,
            channel,
            knownChannels,
          })
        }

        let filePath: string | undefined
        const filePathRaw = args["filePath"]
        if (filePathRaw !== undefined) {
          const parsed = trimmedString(filePathRaw)
          if (parsed === undefined) {
            return usageRefusal("filePath must be a non-empty string when given", "file_path_invalid", "Pass filePath as a non-empty path.", { platform, field: "filePath" })
          }
          filePath = parsed
        }

        const textRequiredFor: readonly MessengerOp[] = ["post", "edit", "thread", "topic", "draft"]
        if (textRequiredFor.includes(op) && (text === undefined || text.trim() === "")) {
          return usageRefusal("text is required and must be non-empty for this op", "text_required", `Pass text for op ${op} on ${platform}.`, { platform, op })
        }
        if (op === "edit" && threadRef === undefined) {
          return usageRefusal("threadRef is required for edit (message ref to edit)", "thread_ref_required", "Pass threadRef as the existing message ref to edit.", { platform, op })
        }
        if (op === "thread" && threadRef === undefined) {
          return usageRefusal("threadRef is required for thread (existing thread to post into)", "thread_ref_required", "Pass threadRef as the existing thread ref.", { platform, op })
        }
        if (op === "upload") {
          if (filePath === undefined) {
            return usageRefusal("filePath is required for upload", "file_path_required", "Pass filePath as an existing regular file.", { platform, op })
          }
          const problem = regularFileProblem(filePath, { missing: "file_not_found", notRegular: "file_not_regular" })
          if (problem !== undefined) {
            return refusal({ error: problem.error, kind: problem.kind, code: problem.code, hint: problem.hint, retryable: false, platform, op, filePath })
          }
        }

        if (!hasTransport(platform)) {
          return refusal({
            error: `transport not configured for platform ${platform}`,
            kind: "wrong_state",
            code: "transport_not_configured",
            hint: `Inject a MessengerTransportPort for ${platform} via createDoriMessengerFeature({ transports: { ${platform}: port } }) or pass fetchFn.`,
            retryable: false,
            platform,
            op,
            channel,
          })
        }

        const tokenRef = tokenRefOf(platform)
        if (tokenRef === undefined) {
          return refusal({
            error: `token ref not configured for platform ${platform}`,
            kind: "wrong_state",
            code: "token_ref_not_configured",
            hint: `Set platforms.${platform}.tokenRef to env:NAME or file:<path> (for example env:${platform.toUpperCase()}_BOT_TOKEN); never store a literal token in config.`,
            retryable: false,
            platform,
            configField: `platforms.${platform}.tokenRef`,
          })
        }

        let token: string
        try {
          token = loadTokenFromRef(tokenRef, envOf())
        } catch (err) {
          const literalRef = isLiteralTokenLike(tokenRef) ? tokenRef : ""
          if (err instanceof DoriSdkError) {
            return refusal({
              error: scrub(err.message, [literalRef]),
              kind: err.kind,
              code: err.code,
              hint: scrub(err.hint, [literalRef]),
              retryable: err.retryable,
              platform,
            })
          }
          return refusal({
            error: `token could not be loaded for platform ${platform}`,
            kind: "wrong_state",
            code: "token_load_failed",
            hint: "Check the configured token ref exists and is readable, then retry.",
            retryable: false,
            platform,
          })
        }

        const secrets = [token, ...(text !== undefined ? [text] : [])]
        let outcome: MessengerTransportSendResult
        try {
          outcome = await callTransport(platform, {
            platform,
            op,
            channel,
            ...(text !== undefined ? { text } : {}),
            ...(threadRef !== undefined ? { threadRef } : {}),
            ...(filePath !== undefined ? { filePath } : {}),
            token,
          })
        } catch (err) {
          return refusal({
            error: scrub(errorText(err), secrets),
            kind: "outcome_unknown",
            code: "transport_send_failed",
            hint: "The transport failed after dispatch may have happened; verify delivery before retrying.",
            retryable: false,
            platform,
            op,
            channel,
          })
        }

        if (!isRecord(outcome) || outcome.ok !== true) {
          const transportError =
            isRecord(outcome) && typeof outcome.error === "string" && outcome.error !== ""
              ? scrub(outcome.error, secrets)
              : `transport refused send for platform ${platform}`
          return refusal({
            error: transportError,
            kind: "wrong_state",
            code: "transport_send_failed",
            hint: "Check the platform, channel, and transport configuration, then retry.",
            retryable: false,
            platform,
            op,
            channel,
            ...(isRecord(outcome) && typeof outcome.status === "number" ? { status: outcome.status } : {}),
          })
        }

        const messageId =
          typeof outcome.messageId === "string" && outcome.messageId !== "" ? outcome.messageId : undefined
        const entry: ThreadLedgerEntry = {
          platform,
          channel,
          op,
          at: new Date(nowOf()).toISOString(),
          ...(messageId !== undefined ? { messageId } : {}),
          ...(threadRef !== undefined ? { threadRef } : {}),
        }
        const ledger = appendLedger(entry)
        return {
          ok: true,
          platform,
          op,
          channel,
          ...(threadRef !== undefined ? { threadRef } : {}),
          ...(messageId !== undefined ? { messageId } : {}),
          ledgerWritten: ledger.written,
          ...(ledger.error !== undefined ? { ledgerError: scrub(ledger.error, secrets) } : {}),
        }
      }

      // --- messenger_status --------------------------------------------------------

      const messengerStatus = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const platformRaw = args["platform"]
        if (platformRaw === undefined) return statusResult(undefined)
        if (!isMessengerPlatform(platformRaw)) {
          return usageRefusal(
            `invalid platform: expected one of ${MESSENGER_PLATFORMS.join(", ")}`,
            "invalid_platform",
            `Pass platform as one of ${MESSENGER_PLATFORMS.join(", ")}, or omit it for all platforms.`,
            { validPlatforms: [...MESSENGER_PLATFORMS] },
          )
        }
        return statusResult(platformRaw)
      }

      // --- messenger_transcribe ------------------------------------------------------

      const runStt = async (input: SttRunInput): Promise<SttRunResult | string> => {
        const runner = deps.sttRunner
        if (runner === undefined || runner === null) throw new Error("stt runner is not configured")
        if (typeof runner === "function") return await runner(input)
        if (typeof runner.run === "function") return await runner.run(input.argv, input.filePath, input.language)
        throw new Error("stt runner is not configured")
      }

      const hasSttRunner = (): boolean => {
        const runner = deps.sttRunner
        if (runner === undefined || runner === null) return false
        if (typeof runner === "function") return true
        return typeof runner.run === "function"
      }

      const messengerTranscribe = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const filePath = trimmedString(args["filePath"])
        if (filePath === undefined) {
          return usageRefusal("filePath is required and must be a non-empty string", "file_path_required", "Pass filePath as an existing audio file path.")
        }
        let language: string | undefined
        const languageRaw = args["language"]
        if (languageRaw !== undefined) {
          const parsed = trimmedString(languageRaw)
          if (parsed === undefined || /[\s\u0000-\u001f\u007f]/.test(parsed)) {
            return usageRefusal("language must be a non-empty string without whitespace when given", "invalid_language", "Pass language as a short code such as en, or omit it.")
          }
          language = parsed
        }

        const fileProblem = regularFileProblem(filePath, { missing: "file_not_found", notRegular: "file_not_regular" })
        if (fileProblem !== undefined) {
          return refusal({ error: fileProblem.error, kind: fileProblem.kind, code: fileProblem.code, hint: fileProblem.hint, retryable: false, filePath })
        }

        if (!hasSttRunner()) {
          return refusal({
            error: "stt runner not configured",
            kind: "wrong_state",
            code: "stt_not_configured",
            hint: "Inject an sttRunner port via createDoriMessengerFeature({ sttRunner }) that executes the configured sttArgv without a shell.",
            retryable: false,
            filePath,
            configField: "sttArgv",
          })
        }

        const template = config.sttArgv
        if (template === undefined || template.length === 0) {
          return refusal({
            error: "stt argv template not configured",
            kind: "wrong_state",
            code: "stt_argv_not_configured",
            hint: "Set sttArgv in config, for example [\"stt-cli\", \"--file\", \"{file}\", \"--lang\", \"{language}\"].",
            retryable: false,
            filePath,
            configField: "sttArgv",
          })
        }

        let sawFile = false
        let sawLanguage = false
        const argv = template.map((element) => {
          let out = element
          if (out.includes("{file}")) {
            sawFile = true
            out = out.split("{file}").join(filePath)
          }
          if (language !== undefined && out.includes("{language}")) {
            sawLanguage = true
            out = out.split("{language}").join(language)
          }
          return out
        })
        if (!sawFile) argv.push(filePath)
        if (language !== undefined && !sawLanguage) argv.push("--language", language)

        let result: SttRunResult | string
        try {
          result = await runStt({ argv, filePath, ...(language !== undefined ? { language } : {}) })
        } catch (err) {
          return refusal({
            error: errorText(err),
            kind: "wrong_state",
            code: "stt_runner_failed",
            hint: "Check the configured STT argv and runner, then retry.",
            retryable: false,
            filePath,
          })
        }

        if (typeof result === "string") {
          result = { stdout: result }
        }
        if (!isRecord(result) || typeof result["stdout"] !== "string") {
          return refusal({
            error: "stt runner returned an unreadable result",
            kind: "wrong_state",
            code: "stt_runner_failed",
            hint: "The STT runner must return { stdout: string }.",
            retryable: false,
            filePath,
          })
        }
        const status = result["status"]
        const runnerError = typeof result["error"] === "string" && result["error"] !== "" ? result["error"] : undefined
        if (runnerError !== undefined || (typeof status === "number" && status !== 0)) {
          const stderr = typeof result["stderr"] === "string" ? result["stderr"].trim() : ""
          return refusal({
            error: runnerError ?? (stderr !== "" ? `stt runner failed: ${stderr}` : `stt runner failed with status ${String(status)}`),
            kind: "wrong_state",
            code: "stt_runner_failed",
            hint: "Check the configured STT argv and input file, then retry.",
            retryable: false,
            filePath,
            ...(typeof status === "number" ? { status } : {}),
          })
        }

        const transcript = (result["stdout"] as string).trim()
        if (transcript === "") {
          return refusal({
            error: "transcription returned empty output",
            kind: "wrong_state",
            code: "empty_transcript",
            hint: "Check the audio file and STT configuration; empty output is an error, not an empty message.",
            retryable: false,
            filePath,
          })
        }
        return {
          ok: true,
          transcript,
          chars: transcript.length,
          filePath,
          ...(language !== undefined ? { language } : {}),
        }
      }

      const tools: Record<string, V1ToolDefinition> = {
        messenger_send: {
          description:
            "Send to telegram, slack, or discord through an injected transport port. Validates platform, per-platform op, known channel (config channels or thread ledger), and text (dollar-paren sequences and control characters refuse). The platform token is loaded only at the send boundary from the configured env/file ref and passed only to the transport. Successful sends append to the thread ledger.",
          args: {
            type: "object",
            properties: {
              platform: { type: "string", enum: [...MESSENGER_PLATFORMS] },
              op: { type: "string", enum: [...MESSENGER_OPS] },
              channel: { type: "string" },
              text: { type: "string" },
              threadRef: { type: "string" },
              filePath: { type: "string" },
            },
            required: ["platform", "op", "channel"],
          },
          execute: async (args) => messengerSend(args),
        },
        messenger_status: {
          description:
            "Report per-platform messenger configuration without reading token values: configured-or-not per token ref, transport presence, configured channel names, owner id count, and thread ledger count.",
          args: {
            type: "object",
            properties: { platform: { type: "string", enum: [...MESSENGER_PLATFORMS] } },
          },
          execute: async (args) => messengerStatus(args),
        },
        messenger_transcribe: {
          description:
            "Transcribe an audio file through the configured STT argv port. The file path is substituted into sttArgv as a single argv element; no shell runs here. Empty STT output is an error result.",
          args: {
            type: "object",
            properties: {
              filePath: { type: "string" },
              language: { type: "string" },
            },
            required: ["filePath"],
          },
          execute: async (args) => messengerTranscribe(args),
        },
      }

      return { tools }
    },
  })
}

export const doriMessenger = createDoriMessengerFeature()
