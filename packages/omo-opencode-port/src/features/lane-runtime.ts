// lane-runtime (W1a): stateless session-runtime microlith. It lists, probes,
// and reads lanes (host sessions, remote sessions, tmux panes) behind one
// backend order: local HostClient first, then the remote-sessions port, then
// a tmux lane port, then the external hc/herdr binaries as a presence probe
// only (pane operations belong to term-gateway, W1c).
//
// Soft service keys probed at CALL time (never hard init failures, so init
// order does not matter):
//   - "remote-sessions": the key remote-sessions.ts actually registers via
//     services.set("remote-sessions", port). The port shape there is
//     RemoteSessionsPort: list(baseUrl, headers) and waitIdle(baseUrl,
//     sessionID, timeoutMs, headers) are used; that port has no transcript
//     read method, so remote reads refuse honestly unless a lane-shaped
//     read duck (read/readMessages/messages) is present on the port object.
//     "remote-sessions.port" is probed second as a fallback alias.
//   - "tmux.port": documented soft key for a future tmux lane port. The
//     tmux feature in tmux-openclaw.ts registers NO service today (tools
//     only), so this probe normally misses and the backend is reported
//     unavailable. "tmux" is probed second as a fallback alias. A tmux port
//     may expose listPanes/list, probe, and read/capture duck methods.
// Deps-injected ports (deps.remotePort / deps.tmuxPort) win over services.
//
// Local probe state comes from HostClient session get/messages records plus
// PromptGatePort.isActive via ctx.injector. Prompt delivery, if a later lane
// needs it, goes only through ctx.injector; this microlith never dispatches
// prompts itself and never touches raw host prompt calls. No durable state:
// results are computed per call and discarded. Secrets (remote headers and
// env values) are never placed in results, argv, or error text.

import { accessSync, statSync } from "node:fs"
import { X_OK } from "node:constants"
import { delimiter, join } from "node:path"
import type { HostClient, V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature, type PromptGatePort } from "../kernel/micro-feature.ts"
import {
  parseRemoteSessionsConfig,
  resolveRemoteHeadersDetailed,
  type RemoteSessionsConfig,
} from "./remote-sessions.ts"
import { probeDoctorBinaries, type DoctorWhichFn } from "./lifecycle.ts"

export const SESSION_RUNTIME_SERVICE_KEY = "session-runtime"
export const REMOTE_SESSIONS_SERVICE_KEY = "remote-sessions"
export const REMOTE_SESSIONS_PORT_SERVICE_KEY = "remote-sessions.port"
export const TMUX_PORT_SERVICE_KEY = "tmux.port"
export const TMUX_SERVICE_KEY = "tmux"

export const LANE_BACKENDS = ["local", "remote", "tmux", "hc"] as const
export type LaneBackend = (typeof LANE_BACKENDS)[number]

export const LANE_TOOLS = ["lane_sessions", "lane_probe", "lane_read"] as const

export const PROBE_WORDS = ["idle", "working", "waiting", "blocked", "done", "error", "unknown", "shell", "gone"] as const
export type ProbeWord = (typeof PROBE_WORDS)[number]

export const HC_INSTALL_HINT =
  "Install herdr or hc (the doriterm terminal substrate) so it is on PATH, then retry; hc pane operations are owned by term-gateway, not lane-runtime."

const DEFAULT_READ_LIMIT = 50
const MAX_READ_LIMIT = 500
const MAX_TEXT_CHARS = 20000

export interface LaneSessionEntry {
  id: string
  backend: LaneBackend
  probe: ProbeWord
  state: ProbeWord
  title?: string
  directory?: string
  parentID?: string
  remote?: string
  provenance?: string
  created?: number
  updated?: number
  [key: string]: unknown
}

export interface LaneBackendAttempt {
  backend: LaneBackend
  available: boolean
  reason?: string
  hint?: string
  binary?: string
  path?: string
}

export interface LaneReadPayload {
  text: string
  messages?: unknown[]
  count: number
  total?: number
  truncated: boolean
}

export interface LaneSessionsInput {
  backend?: string
  remote?: string
}

export interface LaneProbeInput {
  sessionID?: string
  ref?: string
  lane?: string
  pane?: string
  backend?: string
  remote?: string
}

export interface LaneReadInput extends LaneProbeInput {
  limit?: number
  lines?: number
  maxLines?: number
  tail?: number
}

export interface SessionRuntimePort {
  listSessions(input?: LaneSessionsInput): Promise<Record<string, unknown>>
  probe(input: LaneProbeInput): Promise<Record<string, unknown>>
  read(input: LaneReadInput): Promise<Record<string, unknown>>
}

export interface LaneRemotePort {
  list?(baseUrl: string, headers?: Record<string, string>): Promise<unknown>
  listSessions?(): Promise<unknown>
  waitIdle?(baseUrl: string, sessionID: string, timeoutMs?: number, headers?: Record<string, string>): Promise<unknown>
  probe?(ref: string): Promise<unknown>
  read?(sessionID: string): Promise<unknown>
  readMessages?(sessionID: string): Promise<unknown>
  messages?(sessionID: string): Promise<unknown>
  [key: string]: unknown
}

export interface LaneTmuxPort {
  listPanes?(): Promise<unknown>
  listSessions?(): Promise<unknown>
  list?(): Promise<unknown>
  probe?(ref: string): Promise<unknown>
  status?(ref?: string): Promise<unknown>
  capture?(pane: string): Promise<unknown>
  read?(pane: string): Promise<unknown>
  [key: string]: unknown
}

export interface LaneRuntimeDeps {
  client?: HostClient
  injector?: PromptGatePort
  services?: Map<string, unknown>
  remotePort?: LaneRemotePort
  tmuxPort?: LaneTmuxPort
  whichFn?: DoctorWhichFn
  which?: DoctorWhichFn
  env?: Record<string, string | undefined>
  config?: unknown
  remotes?: RemoteSessionsConfig["remotes"]
  activeRemote?: string
  defaultReadLimit?: number
}

type AnyFn = (this: unknown, ...args: unknown[]) => unknown

type OpResult =
  | { status: "ok"; attempt: LaneBackendAttempt; sessions?: LaneSessionEntry[]; word?: ProbeWord; active?: boolean; read?: LaneReadPayload }
  | { status: "not_found"; attempt: LaneBackendAttempt }
  | { status: "failed"; attempt: LaneBackendAttempt }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object"
}

function strField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function numField(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function notFoundish(text: string): boolean {
  return /not found|no such|does not exist|unknown session|unknown pane|can't find pane|cannot find pane|404/i.test(text)
}

function getFn(obj: unknown, names: readonly string[]): AnyFn | undefined {
  if (!isObjectLike(obj)) return undefined
  for (const name of names) {
    const value = (obj as Record<string, unknown>)[name]
    if (typeof value === "function") return value as unknown as AnyFn
  }
  return undefined
}

function unwrapRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const data = raw["data"]
  if (isRecord(data) && (strField(data, "id", "sessionID", "pane_id", "pane") !== undefined)) return data
  const session = raw["session"]
  if (isRecord(session) && (strField(session, "id", "sessionID", "pane_id", "pane") !== undefined)) return session
  return raw
}

function extractArray(raw: unknown): unknown[] | undefined {
  if (Array.isArray(raw)) return raw
  if (!isRecord(raw)) return undefined
  for (const key of ["data", "messages", "sessions", "items", "results", "panes"] as const) {
    const inner = raw[key]
    if (Array.isArray(inner)) return inner
  }
  if (strField(raw, "id", "sessionID", "pane_id", "pane") !== undefined) return [raw]
  return undefined
}

// ---------------------------------------------------------------------------
// Probe word mapping (pure)
// ---------------------------------------------------------------------------

const WORD_ALIASES: Record<string, ProbeWord> = {
  idle: "idle",
  ready: "idle",
  available: "idle",
  free: "idle",
  standby: "idle",
  working: "working",
  busy: "working",
  running: "working",
  active: "working",
  in_progress: "working",
  inprogress: "working",
  progress: "working",
  generating: "working",
  thinking: "working",
  processing: "working",
  executing: "working",
  started: "working",
  in_use: "working",
  waiting: "waiting",
  wait: "waiting",
  pending: "waiting",
  awaiting: "waiting",
  needs_input: "waiting",
  need_input: "waiting",
  waiting_input: "waiting",
  waiting_for_input: "waiting",
  waiting_on_user: "waiting",
  blocked_on_user: "waiting",
  pending_input: "waiting",
  question: "waiting",
  asking: "waiting",
  permission: "waiting",
  blocked: "blocked",
  stuck: "blocked",
  stalled: "blocked",
  deadlock: "blocked",
  deadlocked: "blocked",
  done: "done",
  complete: "done",
  completed: "done",
  finished: "done",
  finish: "done",
  success: "done",
  succeeded: "done",
  passed: "done",
  error: "error",
  errored: "error",
  failed: "error",
  failure: "error",
  failing: "error",
  crashed: "error",
  crash: "error",
  exception: "error",
  aborted: "error",
  cancelled: "error",
  canceled: "error",
  unknown: "unknown",
  undefined_word: "unknown",
  shell: "shell",
  bash: "shell",
  zsh: "shell",
  sh: "shell",
  fish: "shell",
  powershell: "shell",
  pwsh: "shell",
  cmd: "shell",
  gone: "gone",
  dead: "gone",
  missing: "gone",
  not_found: "gone",
  notfound: "gone",
  exited: "gone",
  terminated: "gone",
  closed: "gone",
  removed: "gone",
  destroyed: "gone",
  absent: "gone",
  no_such: "gone",
  no_such_pane: "gone",
}

const SHELL_COMMANDS = new Set(["shell", "bash", "zsh", "sh", "fish", "powershell", "pwsh", "cmd", "-bash", "-zsh", "-sh", "-fish"])
const AGENT_COMMANDS = new Set(["opencode", "claude", "codex", "herdr", "hc", "agent", "omo"])

function wordFromString(raw: string): ProbeWord | undefined {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/^_+|_+$/g, "")
  if (key === "") return undefined
  return WORD_ALIASES[key]
}

function finishedWord(backend: string | undefined): ProbeWord {
  // A finished turn on a host session means the lane is free for the next
  // prompt (idle). Terminal backends report a finished pane as done.
  return backend === "local" || backend === "remote" ? "idle" : "done"
}

type AssistantOutcome = "error" | "finished" | "unfinished" | "none"

function lastAssistantOutcome(entries: readonly unknown[]): AssistantOutcome {
  for (let i = entries.length - 1; i >= 0; i--) {
    const raw = entries[i]
    if (!isRecord(raw)) continue
    const info = isRecord(raw["info"]) ? (raw["info"] as Record<string, unknown>) : raw
    const role = strField(info, "role") ?? strField(raw, "role")
    if (role !== undefined && role !== "assistant") continue
    if (role === undefined && entries.length > 1) continue
    const finish = strField(info, "finish") ?? strField(raw, "finish")
    if (finish !== undefined) {
      return wordFromString(finish) === "error" ? "error" : "finished"
    }
    const errValue = info["error"] ?? raw["error"]
    if (errValue !== undefined && errValue !== null && errValue !== false && errValue !== "") return "error"
    const time = isRecord(info["time"]) ? info["time"] : isRecord(raw["time"]) ? raw["time"] : undefined
    if (time !== undefined && typeof time["completed"] === "number") return "finished"
    if (typeof info["completedAt"] === "number" || typeof raw["completedAt"] === "number") return "finished"
    if (info["done"] === true || raw["done"] === true) return "finished"
    return "unfinished"
  }
  return "none"
}

/**
 * Pure probe-word mapping. Strings are matched case-insensitively through an
 * alias table; booleans mean active (working) or inactive (idle); records are
 * read through state/status/probe/phase fields, then explicit boolean flags,
 * then finish markers. A finished turn maps to idle on local/remote backends
 * and to done elsewhere. Anything unrecognized maps to unknown.
 */
export function mapProbeWord(input: unknown, backend?: string): ProbeWord {
  if (typeof input === "boolean") return input ? "working" : "idle"
  if (typeof input === "string") {
    const trimmed = input.trim()
    if (backend === "tmux") {
      const cmd = trimmed.toLowerCase().replace(/^-/, "")
      const base = cmd.split("/").pop() ?? cmd
      if (SHELL_COMMANDS.has(base)) return "shell"
      if (AGENT_COMMANDS.has(base)) return "working"
    }
    return wordFromString(trimmed) ?? "unknown"
  }
  if (Array.isArray(input)) {
    const outcome = lastAssistantOutcome(input)
    if (outcome === "error") return "error"
    if (outcome === "finished") return finishedWord(backend)
    if (outcome === "unfinished") return "working"
    return "unknown"
  }
  if (!isRecord(input)) return "unknown"

  const record = input
  const paneDead = record["pane_dead"] ?? record["paneDead"]
  if (
    record["dead"] === true ||
    paneDead === true ||
    paneDead === 1 ||
    paneDead === "1" ||
    paneDead === "true" ||
    record["exists"] === false ||
    record["found"] === false ||
    record["gone"] === true
  ) {
    return "gone"
  }

  const command = strField(record, "pane_current_command", "paneCurrentCommand", "current_command")
  if (command !== undefined) {
    const base = (command.toLowerCase().split("/").pop() ?? command.toLowerCase()).replace(/^-/, "")
    if (SHELL_COMMANDS.has(base)) return "shell"
    if (AGENT_COMMANDS.has(base)) return "working"
  }

  for (const key of ["state", "status", "probe", "word", "phase", "laneState", "sessionState", "runtimeState"] as const) {
    const value = record[key]
    if (typeof value === "string") {
      const word = wordFromString(value)
      if (word !== undefined && word !== "unknown") return word
    }
  }

  const errValue = record["error"]
  if (typeof errValue === "string" && errValue.trim() !== "") return "error"
  if (record["failed"] === true) return "error"

  if (record["waiting"] === true || record["needsInput"] === true || record["needs_input"] === true) return "waiting"
  if (record["blocked"] === true) return "blocked"
  if (record["idle"] === true) return "idle"
  if (record["active"] === true || record["busy"] === true || record["running"] === true) return "working"
  if (record["idle"] === false) return "working"

  const finish = strField(record, "finish")
  if (finish !== undefined) {
    return wordFromString(finish) === "error" ? "error" : finishedWord(backend)
  }
  if (typeof record["completedAt"] === "number") return finishedWord(backend)
  const time = isRecord(record["time"]) ? record["time"] : undefined
  if (time !== undefined && typeof time["completed"] === "number") return finishedWord(backend)
  if (record["done"] === true || record["completed"] === true) return backend === "local" || backend === "remote" ? finishedWord(backend) : "done"
  if (record["shell"] === true) return "shell"
  return "unknown"
}

// ---------------------------------------------------------------------------
// Session record normalization and transcript text
// ---------------------------------------------------------------------------

function normalizeSessionEntry(raw: unknown, backend: LaneBackend): LaneSessionEntry | undefined {
  const record = unwrapRecord(raw)
  if (record === undefined) return undefined
  const id = strField(record, "id", "sessionID", "sessionId", "pane_id", "paneID", "pane", "target", "name")
  if (id === undefined) return undefined
  const title = strField(record, "title", "name")
  const location = isRecord(record["location"]) ? record["location"] : undefined
  const directory = strField(record, "directory") ?? (location !== undefined ? strField(location, "directory") : undefined)
  const parentID = strField(record, "parentID", "parentId")
  const created = numField(record, "created") ?? (isRecord(record["time"]) ? numField(record["time"], "created") : undefined)
  const updated = numField(record, "updated") ?? (isRecord(record["time"]) ? numField(record["time"], "updated") : undefined)
  const probe = mapProbeWord(record, backend)
  return {
    id,
    backend,
    probe,
    state: probe,
    ...(title !== undefined && title !== id ? { title } : {}),
    ...(directory !== undefined ? { directory } : {}),
    ...(parentID !== undefined ? { parentID } : {}),
    ...(created !== undefined ? { created } : {}),
    ...(updated !== undefined ? { updated } : {}),
  }
}

function textFromEntry(entry: unknown): string {
  if (typeof entry === "string") return entry
  if (!isRecord(entry)) return ""
  const parts = entry["parts"]
  if (Array.isArray(parts)) {
    const joined = parts
      .map((part) => {
        if (!isRecord(part)) return ""
        return strField(part, "text", "content") ?? ""
      })
      .join("")
    if (joined !== "") return joined
  }
  const content = entry["content"]
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) ? (strField(part, "text", "content") ?? "") : typeof part === "string" ? part : ""))
      .join("")
  }
  return strField(entry, "text", "output", "stdout") ?? ""
}

function readPayloadFromMessages(entries: readonly unknown[], limit: number): LaneReadPayload {
  const total = entries.length
  const kept = total > limit ? entries.slice(total - limit) : [...entries]
  let text = kept.map((entry) => textFromEntry(entry)).filter((part) => part !== "").join("\n")
  let truncated = total > limit
  if (text.length > MAX_TEXT_CHARS) {
    text = text.slice(text.length - MAX_TEXT_CHARS)
    truncated = true
  }
  return { text, messages: kept, count: kept.length, total, truncated }
}

function readPayloadFromText(text: string): LaneReadPayload {
  const keptText = text.length > MAX_TEXT_CHARS ? text.slice(text.length - MAX_TEXT_CHARS) : text
  return {
    text: keptText,
    count: keptText === "" ? 0 : keptText.split("\n").length,
    truncated: keptText.length !== text.length,
  }
}

function normalizeReadRaw(raw: unknown, limit: number): LaneReadPayload | undefined {
  if (typeof raw === "string") return readPayloadFromText(raw)
  const entries = extractArray(raw)
  if (entries !== undefined) return readPayloadFromMessages(entries, limit)
  if (isRecord(raw)) {
    const text = strField(raw, "text", "stdout", "output", "content")
    if (text !== undefined) return readPayloadFromText(text)
  }
  return undefined
}

// ---------------------------------------------------------------------------
// PATH lookup for hc/herdr presence (same shape as the lifecycle doctor probe)
// ---------------------------------------------------------------------------

function createPathWhich(env: Record<string, string | undefined>): DoctorWhichFn {
  return (name: string): string | null => {
    try {
      const pathValue = typeof env["PATH"] === "string" ? env["PATH"] : ""
      if (pathValue === "") return null
      const candidates = process.platform === "win32" ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name]
      for (const dir of pathValue.split(delimiter)) {
        if (dir === "") continue
        for (const candidateName of candidates) {
          const candidate = join(dir, candidateName)
          try {
            if (!statSync(candidate).isFile()) continue
            if (process.platform !== "win32") accessSync(candidate, X_OK)
            return candidate
          } catch {
            continue
          }
        }
      }
      return null
    } catch {
      return null
    }
  }
}

const LOCAL_HINT = "Run inside an OpenCode host whose client exposes session list/get/messages, or pass backend remote or tmux."
const REMOTE_HINT =
  'Register the remote-sessions microlith (service key "remote-sessions") with a configured remote baseUrl, or pass backend local or tmux.'
const TMUX_HINT =
  'Register a tmux lane port under service key "tmux.port" (the tmux feature registers no service today), or pass backend local or remote.'

function parseLimit(input: LaneReadInput, fallback: number): number {
  for (const value of [input.limit, input.lines, input.maxLines, input.tail] as const) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return Math.min(Math.floor(value), MAX_READ_LIMIT)
    }
  }
  return Math.min(Math.max(Math.floor(fallback), 1), MAX_READ_LIMIT)
}

function validBackend(value: unknown): LaneBackend | undefined {
  return typeof value === "string" && (LANE_BACKENDS as readonly string[]).includes(value) ? (value as LaneBackend) : undefined
}

function targetOf(input: LaneProbeInput): string | undefined {
  for (const value of [input.sessionID, input.ref, input.lane, input.pane] as const) {
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function refusal(fields: Record<string, unknown>): Record<string, unknown> {
  return { ok: false, ...fields }
}

function uniqueHints(attempts: readonly LaneBackendAttempt[]): string {
  const hints: string[] = []
  for (const attempt of attempts) {
    if (attempt.hint !== undefined && !hints.includes(attempt.hint)) hints.push(attempt.hint)
  }
  return hints.length > 0 ? hints.join(" ") : "Check that at least one lane backend is available, then retry."
}

export function parseLaneRuntimeConfig(input: unknown): RemoteSessionsConfig {
  return parseRemoteSessionsConfig(input)
}

export function createLaneRuntimeFeature(deps: LaneRuntimeDeps = {}): MicroFeature<RemoteSessionsConfig> {
  const defaultLimit =
    typeof deps.defaultReadLimit === "number" && Number.isFinite(deps.defaultReadLimit) && deps.defaultReadLimit > 0
      ? Math.floor(deps.defaultReadLimit)
      : DEFAULT_READ_LIMIT

  return defineFeature<RemoteSessionsConfig>({
    name: "lane-runtime",
    apiVersion: 1,
    provides: ["session-runtime"],
    configSchema: { parse: parseRemoteSessionsConfig },
    claims: { tools: [...LANE_TOOLS] },
    init(ctx: FeatureContext<RemoteSessionsConfig>) {
      const capturedServices: Map<string, unknown> | undefined = deps.services ?? ctx?.services

      const clientOf = (): HostClient | undefined => deps.client ?? ctx?.client
      const injectorOf = (): PromptGatePort | undefined => deps.injector ?? ctx?.injector
      const envOf = (): Record<string, string | undefined> => deps.env ?? process.env
      const configOf = (): RemoteSessionsConfig => {
        if (deps.config !== undefined) return parseRemoteSessionsConfig(deps.config)
        if (deps.remotes !== undefined || deps.activeRemote !== undefined) {
          return parseRemoteSessionsConfig({ remotes: deps.remotes ?? {}, activeRemote: deps.activeRemote })
        }
        return parseRemoteSessionsConfig(ctx?.config ?? {})
      }
      const whichOf = (): DoctorWhichFn => deps.whichFn ?? deps.which ?? createPathWhich(envOf())
      const remotePortOf = (): unknown =>
        deps.remotePort ??
        capturedServices?.get(REMOTE_SESSIONS_SERVICE_KEY) ??
        capturedServices?.get(REMOTE_SESSIONS_PORT_SERVICE_KEY)
      const tmuxPortOf = (): unknown =>
        deps.tmuxPort ?? capturedServices?.get(TMUX_PORT_SERVICE_KEY) ?? capturedServices?.get(TMUX_SERVICE_KEY)

      // --- hc/herdr presence -------------------------------------------------

      interface HcPresence {
        attempt: LaneBackendAttempt
        selected?: string
        path?: string
      }

      const hcPresence = (): HcPresence => {
        let probes: ReturnType<typeof probeDoctorBinaries> = []
        try {
          probes = probeDoctorBinaries(whichOf()).filter((probe) => probe.name === "hc" || probe.name === "herdr")
        } catch {
          probes = []
        }
        const herdr = probes.find((probe) => probe.name === "herdr")
        const hc = probes.find((probe) => probe.name === "hc")
        const selected = herdr?.present === true ? herdr : hc?.present === true ? hc : undefined
        if (selected === undefined) {
          return {
            attempt: {
              backend: "hc",
              available: false,
              binary: "hc/herdr",
              reason: "hc/herdr not found on PATH (probed hc, herdr)",
              hint: HC_INSTALL_HINT,
            },
          }
        }
        const path = selected.path
        return {
          selected: selected.name,
          ...(path !== undefined ? { path } : {}),
          attempt: {
            backend: "hc",
            available: false,
            binary: selected.name,
            ...(path !== undefined ? { path } : {}),
            reason: `${selected.name} present${path !== undefined ? ` at ${path}` : ""} but lane-runtime does not drive hc panes; use term-gateway hc tools`,
            hint: HC_INSTALL_HINT,
          },
        }
      }

      // --- local backend -------------------------------------------------------

      const localSessionObj = (): Record<string, unknown> | undefined => {
        const client = clientOf()
        if (client === undefined) return undefined
        const session = (client as Record<string, unknown>)["session"]
        return isObjectLike(session) ? (session as Record<string, unknown>) : undefined
      }

      const isActiveSafe = async (sessionID: string): Promise<boolean | undefined> => {
        const injector = injectorOf()
        if (injector === undefined || typeof injector.isActive !== "function") return undefined
        try {
          return (await injector.isActive(sessionID)) === true
        } catch {
          return undefined
        }
      }

      const listFromLocal = async (): Promise<OpResult> => {
        const session = localSessionObj()
        const listFn = getFn(session, ["list", "listSessions", "sessions"])
        if (listFn === undefined) {
          return {
            status: "failed",
            attempt: {
              backend: "local",
              available: false,
              reason: "local HostClient exposes no session list method",
              hint: LOCAL_HINT,
            },
          }
        }
        try {
          const raw: unknown = await listFn.call(session, {})
          const entries = extractArray(raw) ?? []
          const sessions: LaneSessionEntry[] = []
          for (const entryRaw of entries) {
            const entry = normalizeSessionEntry(entryRaw, "local")
            if (entry !== undefined) sessions.push(entry)
          }
          for (const entry of sessions) {
            const active = await isActiveSafe(entry.id)
            if (active === true) {
              entry.probe = "working"
              entry.state = "working"
            }
          }
          return { status: "ok", attempt: { backend: "local", available: true }, sessions }
        } catch (err) {
          return {
            status: "failed",
            attempt: { backend: "local", available: false, reason: `local session list failed: ${errorText(err)}`, hint: LOCAL_HINT },
          }
        }
      }

      const probeLocal = async (target: string): Promise<OpResult> => {
        const session = localSessionObj()
        const getFnLocal = getFn(session, ["get", "getSession", "retrieve"])
        const messagesFn = getFn(session, ["messages", "listMessages", "getMessages"])
        const listFn = getFn(session, ["list", "listSessions", "sessions"])
        if (getFnLocal === undefined && messagesFn === undefined && listFn === undefined) {
          return {
            status: "failed",
            attempt: {
              backend: "local",
              available: false,
              reason: "local HostClient exposes no session get/list/messages methods",
              hint: LOCAL_HINT,
            },
          }
        }

        let record: Record<string, unknown> | undefined
        let entries: unknown[] | undefined
        let sawAuthority = false

        if (getFnLocal !== undefined) {
          try {
            const raw: unknown = await getFnLocal.call(session, { path: { id: target } })
            record = unwrapRecord(raw)
            if (record !== undefined) sawAuthority = true
          } catch (err) {
            const text = errorText(err)
            if (notFoundish(text)) {
              return {
                status: "not_found",
                attempt: { backend: "local", available: true, reason: `local session not found: ${text}`, hint: LOCAL_HINT },
              }
            }
            // Non-definitive get failure: fall through to messages/list below.
          }
        }

        if (messagesFn !== undefined) {
          try {
            const raw: unknown = await messagesFn.call(session, { path: { id: target } })
            entries = extractArray(raw) ?? []
            sawAuthority = true
          } catch (err) {
            const text = errorText(err)
            if (notFoundish(text)) {
              return {
                status: "not_found",
                attempt: { backend: "local", available: true, reason: `local session not found: ${text}`, hint: LOCAL_HINT },
              }
            }
          }
        }

        if (!sawAuthority && listFn !== undefined) {
          try {
            const raw: unknown = await listFn.call(session, {})
            const listed = extractArray(raw) ?? []
            const foundRaw = listed.find((entryRaw) => {
              const entry = normalizeSessionEntry(entryRaw, "local")
              return entry !== undefined && entry.id === target
            })
            if (foundRaw === undefined) {
              return {
                status: "not_found",
                attempt: { backend: "local", available: true, reason: "local session list has no such session", hint: LOCAL_HINT },
              }
            }
            record = unwrapRecord(foundRaw)
            sawAuthority = true
          } catch (err) {
            return {
              status: "failed",
              attempt: { backend: "local", available: false, reason: `local session list failed: ${errorText(err)}`, hint: LOCAL_HINT },
            }
          }
        }

        if (!sawAuthority) {
          return {
            status: "failed",
            attempt: {
              backend: "local",
              available: false,
              reason: "local HostClient returned no session record or messages",
              hint: LOCAL_HINT,
            },
          }
        }

        const active = await isActiveSafe(target)
        let word: ProbeWord
        if (active === true) {
          word = "working"
        } else {
          const recordWord = record !== undefined ? mapProbeWord(record, "local") : "unknown"
          if (["error", "blocked", "waiting", "done", "shell", "gone"].includes(recordWord)) {
            word = recordWord
          } else if (entries !== undefined) {
            const outcome = lastAssistantOutcome(entries)
            if (outcome === "error") word = "error"
            else if (outcome === "finished") word = "idle"
            else if (outcome === "unfinished") word = "working"
            else if (record !== undefined) word = "idle"
            else word = "unknown"
          } else if (recordWord === "working") {
            word = "working"
          } else if (record !== undefined) {
            word = "idle"
          } else {
            word = "unknown"
          }
        }
        return {
          status: "ok",
          attempt: { backend: "local", available: true },
          word,
          ...(active !== undefined ? { active } : {}),
        }
      }

      const readLocal = async (target: string, limit: number): Promise<OpResult> => {
        const session = localSessionObj()
        const messagesFn = getFn(session, ["messages", "listMessages", "getMessages"])
        if (messagesFn === undefined) {
          return {
            status: "failed",
            attempt: {
              backend: "local",
              available: false,
              reason: "local HostClient exposes no session messages method for reading transcripts",
              hint: LOCAL_HINT,
            },
          }
        }
        try {
          const raw: unknown = await messagesFn.call(session, { path: { id: target } })
          const entries = extractArray(raw) ?? []
          return { status: "ok", attempt: { backend: "local", available: true }, read: readPayloadFromMessages(entries, limit) }
        } catch (err) {
          const text = errorText(err)
          if (notFoundish(text)) {
            return {
              status: "not_found",
              attempt: { backend: "local", available: true, reason: `local session not found: ${text}`, hint: LOCAL_HINT },
            }
          }
          return {
            status: "failed",
            attempt: { backend: "local", available: false, reason: `local session read failed: ${text}`, hint: LOCAL_HINT },
          }
        }
      }

      // --- remote backend --------------------------------------------------------

      interface ResolvedRemote {
        name: string
        baseUrl?: string
        headers: Record<string, string>
      }

      const resolveRemote = (requested: string | undefined): ResolvedRemote | { error: string } => {
        const config = configOf()
        const remotes = config.remotes ?? {}
        const names = Object.keys(remotes)
        const name = requested?.trim() || config.activeRemote || (names.length === 1 ? names[0] : undefined)
        if (name === undefined) {
          return { error: "no remote selected: pass remote or set activeRemote in lane-runtime config" }
        }
        if (!(name in remotes)) {
          return { error: `unknown remote "${name}" (configured: ${names.length > 0 ? names.join(", ") : "none"})` }
        }
        const entry = remotes[name] ?? {}
        const baseUrl = entry.baseUrl?.trim() || entry.url?.trim()
        const headers = resolveRemoteHeadersDetailed(entry, envOf()).headers
        return { name, ...(baseUrl !== undefined && baseUrl !== "" ? { baseUrl } : {}), headers }
      }

      const remoteUnavailable = (reason: string): OpResult => ({
        status: "failed",
        attempt: { backend: "remote", available: false, reason, hint: REMOTE_HINT },
      })

      const listFromRemote = async (requestedRemote: string | undefined): Promise<OpResult> => {
        const port = remotePortOf()
        if (port === undefined || port === null) {
          return remoteUnavailable(`no remote port registered under service key "${REMOTE_SESSIONS_SERVICE_KEY}"`)
        }
        const laneListFn = getFn(port, ["listSessions"])
        if (laneListFn !== undefined) {
          try {
            const raw: unknown = await laneListFn.call(port)
            const entries = (extractArray(raw) ?? []).map((entryRaw) => normalizeSessionEntry(entryRaw, "remote")).filter(
              (entry): entry is LaneSessionEntry => entry !== undefined,
            )
            return { status: "ok", attempt: { backend: "remote", available: true }, sessions: entries }
          } catch (err) {
            return remoteUnavailable(`remote session list failed: ${errorText(err)}`)
          }
        }
        const listFn = getFn(port, ["list"])
        if (listFn === undefined) {
          return remoteUnavailable("remote port exposes no list method")
        }
        const resolved = resolveRemote(requestedRemote)
        if ("error" in resolved) return remoteUnavailable(resolved.error)
        if (resolved.baseUrl === undefined && deps.remotePort === undefined) {
          return remoteUnavailable(`remote "${resolved.name}" has no baseUrl configured`)
        }
        try {
          const raw: unknown = await listFn.call(port, resolved.baseUrl ?? "", resolved.headers)
          const sessions = (extractArray(raw) ?? [])
            .map((entryRaw) => normalizeSessionEntry(entryRaw, "remote"))
            .filter((entry): entry is LaneSessionEntry => entry !== undefined)
            .map((entry) => ({ ...entry, remote: resolved.name, provenance: `remote:${resolved.name}` }))
          return { status: "ok", attempt: { backend: "remote", available: true }, sessions }
        } catch (err) {
          return remoteUnavailable(`remote session list failed: ${errorText(err)}`)
        }
      }

      const probeRemote = async (target: string, requestedRemote: string | undefined): Promise<OpResult> => {
        const port = remotePortOf()
        if (port === undefined || port === null) {
          return remoteUnavailable(`no remote port registered under service key "${REMOTE_SESSIONS_SERVICE_KEY}"`)
        }
        const probeFn = getFn(port, ["probe"])
        if (probeFn !== undefined) {
          try {
            const raw: unknown = await probeFn.call(port, target)
            const word = isRecord(raw) && typeof raw["probe"] === "string" ? mapProbeWord(raw["probe"], "remote") : mapProbeWord(raw, "remote")
            return { status: "ok", attempt: { backend: "remote", available: true }, word }
          } catch (err) {
            const text = errorText(err)
            if (notFoundish(text)) {
              return { status: "not_found", attempt: { backend: "remote", available: true, reason: `remote session not found: ${text}`, hint: REMOTE_HINT } }
            }
            return remoteUnavailable(`remote probe failed: ${text}`)
          }
        }
        const resolved = resolveRemote(requestedRemote)
        if ("error" in resolved) return remoteUnavailable(resolved.error)
        const waitIdleFn = getFn(port, ["waitIdle"])
        const listFn = getFn(port, ["list"])
        if (waitIdleFn !== undefined && (resolved.baseUrl !== undefined || deps.remotePort !== undefined)) {
          try {
            const raw: unknown = await waitIdleFn.call(port, resolved.baseUrl ?? "", target, 0, resolved.headers)
            return { status: "ok", attempt: { backend: "remote", available: true }, word: mapProbeWord(raw, "remote") }
          } catch (err) {
            const text = errorText(err)
            if (notFoundish(text)) {
              return { status: "not_found", attempt: { backend: "remote", available: true, reason: `remote session not found: ${text}`, hint: REMOTE_HINT } }
            }
            // Fall through to the list-presence probe below.
          }
        }
        if (listFn !== undefined && (resolved.baseUrl !== undefined || deps.remotePort !== undefined)) {
          try {
            const raw: unknown = await listFn.call(port, resolved.baseUrl ?? "", resolved.headers)
            const entries = (extractArray(raw) ?? []).map((entryRaw) => normalizeSessionEntry(entryRaw, "remote"))
            const found = entries.find((entry) => entry !== undefined && entry.id === target)
            if (found === undefined) {
              return {
                status: "not_found",
                attempt: { backend: "remote", available: true, reason: `remote "${resolved.name}" has no such session`, hint: REMOTE_HINT },
              }
            }
            return { status: "ok", attempt: { backend: "remote", available: true }, word: mapProbeWord(found, "remote") }
          } catch (err) {
            return remoteUnavailable(`remote probe failed: ${errorText(err)}`)
          }
        }
        return remoteUnavailable("remote port exposes no probe, waitIdle, or list method usable without a configured baseUrl")
      }

      const readRemote = async (target: string, requestedRemote: string | undefined, limit: number): Promise<OpResult> => {
        const port = remotePortOf()
        if (port === undefined || port === null) {
          return remoteUnavailable(`no remote port registered under service key "${REMOTE_SESSIONS_SERVICE_KEY}"`)
        }
        const readFn = getFn(port, ["readMessages", "read", "getMessages", "transcript", "getTranscript", "messages"])
        if (readFn === undefined) {
          return {
            status: "failed",
            attempt: {
              backend: "remote",
              available: true,
              reason:
                "remote backend cannot read transcripts: the remote-sessions port exposes no messages read method (list/waitIdle only)",
              hint: REMOTE_HINT,
            },
          }
        }
        const resolved = resolveRemote(requestedRemote)
        const baseUrl = "error" in resolved ? undefined : resolved.baseUrl
        const headers = "error" in resolved ? {} : resolved.headers
        try {
          const raw: unknown =
            readFn.length >= 2 || baseUrl !== undefined
              ? await readFn.call(port, baseUrl ?? "", target, headers)
              : await readFn.call(port, target)
          const payload = normalizeReadRaw(raw, limit)
          if (payload === undefined) {
            return remoteUnavailable("remote read returned an unreadable response")
          }
          return { status: "ok", attempt: { backend: "remote", available: true }, read: payload }
        } catch (err) {
          const text = errorText(err)
          if (notFoundish(text)) {
            return { status: "not_found", attempt: { backend: "remote", available: true, reason: `remote session not found: ${text}`, hint: REMOTE_HINT } }
          }
          return remoteUnavailable(`remote read failed: ${text}`)
        }
      }

      // --- tmux backend ----------------------------------------------------------

      const tmuxUnavailable = (reason: string): OpResult => ({
        status: "failed",
        attempt: { backend: "tmux", available: false, reason, hint: TMUX_HINT },
      })

      const listFromTmux = async (): Promise<OpResult> => {
        const port = tmuxPortOf()
        if (port === undefined || port === null) {
          return tmuxUnavailable(`no tmux lane port registered under service key "${TMUX_PORT_SERVICE_KEY}"`)
        }
        const listFn = getFn(port, ["listPanes", "listSessions", "list", "panes"])
        if (listFn === undefined) {
          return tmuxUnavailable("tmux lane port exposes no listPanes/list method")
        }
        try {
          const raw: unknown = await listFn.call(port)
          const sessions = (extractArray(raw) ?? [])
            .map((entryRaw) => normalizeSessionEntry(entryRaw, "tmux"))
            .filter((entry): entry is LaneSessionEntry => entry !== undefined)
          return { status: "ok", attempt: { backend: "tmux", available: true }, sessions }
        } catch (err) {
          return tmuxUnavailable(`tmux pane list failed: ${errorText(err)}`)
        }
      }

      const probeTmux = async (target: string): Promise<OpResult> => {
        const port = tmuxPortOf()
        if (port === undefined || port === null) {
          return tmuxUnavailable(`no tmux lane port registered under service key "${TMUX_PORT_SERVICE_KEY}"`)
        }
        const probeFn = getFn(port, ["probe"])
        if (probeFn !== undefined) {
          try {
            const raw: unknown = await probeFn.call(port, target)
            const word = isRecord(raw) && typeof raw["probe"] === "string" ? mapProbeWord(raw["probe"], "tmux") : mapProbeWord(raw, "tmux")
            return { status: "ok", attempt: { backend: "tmux", available: true }, word }
          } catch (err) {
            const text = errorText(err)
            if (notFoundish(text)) {
              return { status: "not_found", attempt: { backend: "tmux", available: true, reason: `tmux pane not found: ${text}`, hint: TMUX_HINT } }
            }
            return tmuxUnavailable(`tmux probe failed: ${text}`)
          }
        }
        const captureFn = getFn(port, ["capture", "read"])
        if (captureFn !== undefined) {
          try {
            const raw: unknown = await captureFn.call(port, target)
            const word = isRecord(raw) ? mapProbeWord(raw, "tmux") : "unknown"
            return { status: "ok", attempt: { backend: "tmux", available: true }, word }
          } catch (err) {
            const text = errorText(err)
            if (notFoundish(text)) {
              return { status: "not_found", attempt: { backend: "tmux", available: true, reason: `tmux pane not found: ${text}`, hint: TMUX_HINT } }
            }
            return tmuxUnavailable(`tmux probe failed: ${text}`)
          }
        }
        return tmuxUnavailable("tmux lane port exposes no probe or capture/read method")
      }

      const readTmux = async (target: string, limit: number): Promise<OpResult> => {
        const port = tmuxPortOf()
        if (port === undefined || port === null) {
          return tmuxUnavailable(`no tmux lane port registered under service key "${TMUX_PORT_SERVICE_KEY}"`)
        }
        const readFn = getFn(port, ["read", "capture"])
        if (readFn === undefined) {
          return tmuxUnavailable("tmux lane port exposes no read/capture method")
        }
        try {
          const raw: unknown = await readFn.call(port, target)
          const payload = normalizeReadRaw(raw, limit)
          if (payload === undefined) {
            return tmuxUnavailable("tmux read returned an unreadable response")
          }
          if (payload.messages !== undefined) {
            const textPayload = readPayloadFromMessages(payload.messages, limit)
            return { status: "ok", attempt: { backend: "tmux", available: true }, read: textPayload }
          }
          return { status: "ok", attempt: { backend: "tmux", available: true }, read: payload }
        } catch (err) {
          const text = errorText(err)
          if (notFoundish(text)) {
            return { status: "not_found", attempt: { backend: "tmux", available: true, reason: `tmux pane not found: ${text}`, hint: TMUX_HINT } }
          }
          return tmuxUnavailable(`tmux read failed: ${text}`)
        }
      }

      // --- orchestration ---------------------------------------------------------

      const orderFor = (backend: LaneBackend | undefined): LaneBackend[] =>
        backend !== undefined ? [backend] : [...LANE_BACKENDS]

      const listSessions = async (input: LaneSessionsInput = {}): Promise<Record<string, unknown>> => {
        const requested = input.backend
        const backend = requested === undefined ? undefined : validBackend(requested)
        if (requested !== undefined && backend === undefined) {
          return refusal({
            error: `invalid backend: ${String(requested)} (expected one of ${LANE_BACKENDS.join(", ")}, or omit it)`,
            code: "invalid_arguments",
            kind: "usage",
            hint: `Pass backend as one of ${LANE_BACKENDS.join(", ")}, or omit it to try backends in order.`,
            retryable: false,
            backendsTried: [],
          })
        }
        const attempts: LaneBackendAttempt[] = []
        const sessions: LaneSessionEntry[] = []
        for (const current of orderFor(backend)) {
          if (current === "hc") {
            attempts.push(hcPresence().attempt)
            continue
          }
          const result =
            current === "local"
              ? await listFromLocal()
              : current === "remote"
                ? await listFromRemote(input.remote)
                : await listFromTmux()
          attempts.push(result.attempt)
          if (result.status === "ok" && result.sessions !== undefined) sessions.push(...result.sessions)
        }
        const anyAvailable = attempts.some((attempt) => attempt.available)
        if (backend !== undefined && !anyAvailable) {
          const attempt = attempts[0]
          return refusal({
            error: `backend "${backend}" unavailable: ${attempt?.reason ?? "unavailable"}`,
            code: "backend_unavailable",
            kind: "wrong_state",
            hint: attempt?.hint ?? uniqueHints(attempts),
            retryable: false,
            backendsTried: attempts,
          })
        }
        if (!anyAvailable) {
          return refusal({
            error: `no session backend available (tried: ${orderFor(backend).join(", ")})`,
            code: "no_backend_available",
            kind: "wrong_state",
            hint: uniqueHints(attempts),
            retryable: false,
            backendsTried: attempts,
          })
        }
        return {
          ok: true,
          sessions,
          count: sessions.length,
          backends: attempts,
          backendsTried: attempts,
        }
      }

      const probe = async (input: LaneProbeInput, fallbackSessionID?: string): Promise<Record<string, unknown>> => {
        const target = targetOf(input) ?? (fallbackSessionID?.trim() !== "" ? fallbackSessionID?.trim() : undefined)
        const requested = input.backend
        const backend = requested === undefined ? undefined : validBackend(requested)
        if (requested !== undefined && backend === undefined) {
          return refusal({
            error: `invalid backend: ${String(requested)} (expected one of ${LANE_BACKENDS.join(", ")}, or omit it)`,
            code: "invalid_arguments",
            kind: "usage",
            hint: `Pass backend as one of ${LANE_BACKENDS.join(", ")}, or omit it to try backends in order.`,
            retryable: false,
            backendsTried: [],
          })
        }
        if (target === undefined) {
          return refusal({
            error: "lane target required: pass sessionID, ref, lane, or pane",
            code: "invalid_arguments",
            kind: "usage",
            hint: "Pass sessionID (local or remote session), ref, lane, or pane (tmux target).",
            retryable: false,
            backendsTried: [],
          })
        }
        const attempts: LaneBackendAttempt[] = []
        let definitiveNotFound = false
        for (const current of orderFor(backend)) {
          if (current === "hc") {
            attempts.push(hcPresence().attempt)
            continue
          }
          const result =
            current === "local"
              ? await probeLocal(target)
              : current === "remote"
                ? await probeRemote(target, input.remote)
                : await probeTmux(target)
          attempts.push(result.attempt)
          if (result.status === "not_found") definitiveNotFound = true
          if (result.status === "ok") {
            const word = result.word ?? "unknown"
            return {
              ok: true,
              backend: current,
              ref: target,
              ...(current === "tmux" ? { pane: target } : { sessionID: target }),
              probe: word,
              state: word,
              ...(result.active !== undefined ? { active: result.active } : {}),
              backendsTried: attempts,
            }
          }
        }
        const tried = attempts.map((attempt) => attempt.backend).join(", ")
        const filteredAttempt = backend !== undefined ? attempts[0] : undefined
        return refusal({
          error:
            filteredAttempt !== undefined
              ? definitiveNotFound
                ? `lane "${target}" not found on backend "${backend}": ${filteredAttempt.reason ?? "not found"}`
                : `backend "${backend}" could not probe lane "${target}": ${filteredAttempt.reason ?? "unavailable"}`
              : definitiveNotFound
                ? `lane "${target}" not found on any available backend (tried: ${tried})`
                : `no session backend could probe lane "${target}" (tried: ${tried})`,
          code: definitiveNotFound ? "not_found" : "no_backend_available",
          kind: definitiveNotFound ? "not_found" : "wrong_state",
          hint: uniqueHints(attempts),
          retryable: false,
          ...(definitiveNotFound ? { probe: "gone" as ProbeWord, state: "gone" as ProbeWord } : {}),
          backendsTried: attempts,
        })
      }

      const read = async (input: LaneReadInput, fallbackSessionID?: string): Promise<Record<string, unknown>> => {
        const target = targetOf(input) ?? (fallbackSessionID?.trim() !== "" ? fallbackSessionID?.trim() : undefined)
        const requested = input.backend
        const backend = requested === undefined ? undefined : validBackend(requested)
        if (requested !== undefined && backend === undefined) {
          return refusal({
            error: `invalid backend: ${String(requested)} (expected one of ${LANE_BACKENDS.join(", ")}, or omit it)`,
            code: "invalid_arguments",
            kind: "usage",
            hint: `Pass backend as one of ${LANE_BACKENDS.join(", ")}, or omit it to try backends in order.`,
            retryable: false,
            backendsTried: [],
          })
        }
        if (target === undefined) {
          return refusal({
            error: "lane target required: pass sessionID, ref, lane, or pane",
            code: "invalid_arguments",
            kind: "usage",
            hint: "Pass sessionID (local or remote session), ref, lane, or pane (tmux target).",
            retryable: false,
            backendsTried: [],
          })
        }
        const limit = parseLimit(input, defaultLimit)
        const attempts: LaneBackendAttempt[] = []
        let definitiveNotFound = false
        for (const current of orderFor(backend)) {
          if (current === "hc") {
            attempts.push(hcPresence().attempt)
            continue
          }
          const result =
            current === "local"
              ? await readLocal(target, limit)
              : current === "remote"
                ? await readRemote(target, input.remote, limit)
                : await readTmux(target, limit)
          attempts.push(result.attempt)
          if (result.status === "not_found") definitiveNotFound = true
          if (result.status === "ok" && result.read !== undefined) {
            const payload = result.read
            return {
              ok: true,
              backend: current,
              ref: target,
              ...(current === "tmux" ? { pane: target } : { sessionID: target }),
              text: payload.text,
              lines: payload.text === "" ? [] : payload.text.split("\n"),
              ...(payload.messages !== undefined ? { messages: payload.messages } : {}),
              count: payload.count,
              ...(payload.total !== undefined ? { total: payload.total } : {}),
              truncated: payload.truncated,
              backendsTried: attempts,
            }
          }
        }
        const tried = attempts.map((attempt) => attempt.backend).join(", ")
        const filteredAttempt = backend !== undefined ? attempts[0] : undefined
        return refusal({
          error:
            filteredAttempt !== undefined
              ? definitiveNotFound
                ? `lane "${target}" not found on backend "${backend}": ${filteredAttempt.reason ?? "not found"}`
                : `backend "${backend}" could not read lane "${target}": ${filteredAttempt.reason ?? "unavailable"}`
              : definitiveNotFound
                ? `lane "${target}" not found on any available backend (tried: ${tried})`
                : `no session backend could read lane "${target}" (tried: ${tried})`,
          code: definitiveNotFound ? "not_found" : "no_backend_available",
          kind: definitiveNotFound ? "not_found" : "wrong_state",
          hint: uniqueHints(attempts),
          retryable: false,
          backendsTried: attempts,
        })
      }

      const runtimePort: SessionRuntimePort = {
        listSessions: (input) => listSessions(input ?? {}),
        probe: (input) => probe(input),
        read: (input) => read(input),
      }

      if (capturedServices !== undefined && typeof capturedServices.set === "function") {
        capturedServices.set(SESSION_RUNTIME_SERVICE_KEY, runtimePort)
      }

      const tools: Record<string, V1ToolDefinition> = {
        lane_sessions: {
          description:
            "List lanes (sessions or panes). Backends are tried in order local, remote, tmux, hc when backend is omitted. Remote uses the remote-sessions service port; tmux uses a tmux.port lane port when registered; hc/herdr is a presence probe only and reports why it cannot list here. Unavailable backends are reported per backend, never faked.",
          args: {
            type: "object",
            properties: {
              backend: { type: "string", enum: [...LANE_BACKENDS] },
              remote: { type: "string" },
            },
          },
          async execute(args) {
            return listSessions({
              ...(typeof args.backend === "string" ? { backend: args.backend } : args.backend !== undefined ? { backend: String(args.backend) } : {}),
              ...(typeof args.remote === "string" ? { remote: args.remote } : {}),
            })
          },
        },
        lane_probe: {
          description:
            "Probe one lane and return its probe word (idle, working, waiting, blocked, done, error, unknown, shell, or gone). Backends are tried in order local, remote, tmux, hc; the first backend that answers wins. Local state uses the HostClient plus PromptGatePort.isActive. When no target is passed, the calling session is probed. Exhausted backends refuse with the backends tried.",
          args: {
            type: "object",
            properties: {
              sessionID: { type: "string" },
              ref: { type: "string" },
              lane: { type: "string" },
              pane: { type: "string" },
              backend: { type: "string", enum: [...LANE_BACKENDS] },
              remote: { type: "string" },
            },
          },
          async execute(args, toolCtx) {
            return probe(
              {
                ...(typeof args.sessionID === "string" ? { sessionID: args.sessionID } : {}),
                ...(typeof args.ref === "string" ? { ref: args.ref } : {}),
                ...(typeof args.lane === "string" ? { lane: args.lane } : {}),
                ...(typeof args.pane === "string" ? { pane: args.pane } : {}),
                ...(typeof args.backend === "string" ? { backend: args.backend } : args.backend !== undefined ? { backend: String(args.backend) } : {}),
                ...(typeof args.remote === "string" ? { remote: args.remote } : {}),
              },
              toolCtx?.sessionID,
            )
          },
        },
        lane_read: {
          description:
            "Read a bounded transcript tail for one lane (local session messages, a remote lane read port, or a tmux pane capture). Backends are tried in order local, remote, tmux, hc. The remote-sessions port has no transcript read method, so remote reads refuse honestly unless the port exposes a lane read duck. Returns text plus the kept messages when the backend provides them.",
          args: {
            type: "object",
            properties: {
              sessionID: { type: "string" },
              ref: { type: "string" },
              lane: { type: "string" },
              pane: { type: "string" },
              backend: { type: "string", enum: [...LANE_BACKENDS] },
              remote: { type: "string" },
              limit: { type: "number" },
              lines: { type: "number" },
            },
          },
          async execute(args, toolCtx) {
            return read(
              {
                ...(typeof args.sessionID === "string" ? { sessionID: args.sessionID } : {}),
                ...(typeof args.ref === "string" ? { ref: args.ref } : {}),
                ...(typeof args.lane === "string" ? { lane: args.lane } : {}),
                ...(typeof args.pane === "string" ? { pane: args.pane } : {}),
                ...(typeof args.backend === "string" ? { backend: args.backend } : args.backend !== undefined ? { backend: String(args.backend) } : {}),
                ...(typeof args.remote === "string" ? { remote: args.remote } : {}),
                ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
                ...(typeof args.lines === "number" ? { lines: args.lines } : {}),
              },
              toolCtx?.sessionID,
            )
          },
        },
      }

      return { tools }
    },
  })
}
