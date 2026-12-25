import { spawnSync } from "node:child_process"
import { X_OK } from "node:constants"
import { accessSync, existsSync, statSync } from "node:fs"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { atomicWriteJson, DoriSdkError, readJsonSafe } from "../kernel/dori-helpers.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

// term-gateway (W1c): CLI-wrap over the stock hc binary. Tools drive the hc
// verbs ls/run/read/send/wait as argv arrays through an injected runner port;
// hc state stays inside hc. The only durable state here is the opener ledger
// at <dataDir>/term/ledger.json (terminals this plugin opened via term_run),
// written with the kernel atomic JSON writer. kill/remove/interrupt/events
// are hc CLI verbs, deliberately NOT tools in this wave (plan sections 2.4
// and 3.2); they belong to the omo-port term CLI and daemon surfaces.
// Absent hc is always a refusal result naming the missing binary plus an
// install hint, never a throw and never a fake success (K4).
// Framed-protocol hc client is deferred pending the legal gate: the CLI-wrap
// is sufficient for core waves, and a framed client is built only if it passes.

export const TERM_GATEWAY_TOOLS = ["term_list", "term_run", "term_read", "term_send", "term_wait"] as const
export const TERM_GATEWAY_MCPS = ["doriterm"] as const
export const DORITERM_MCP_NAME = "doriterm"
export const DORITERM_MCP_TOOLS = ["doriterm_term"] as const
export const DORITERM_MCP_OPS = ["list", "run", "read", "send", "wait"] as const
export const DORITERM_MCP_SCOPES = ["read", "act"] as const
export const TERM_GATEWAY_SERVICE_KEYS = ["terminal-runtime", "hc-client"] as const
export const HC_BINARY_NAME = "hc"
export const HC_MISSING_ERROR = "hc binary not found on PATH"
export const HC_INSTALL_HINT =
  "Install hc (herdr-core) via the upstream doriterm/herdr installer and make sure hc is on PATH, or set hcPath in the term-gateway config to the hc binary location."

export type TermGatewayConfig = {
  hcPath?: string
  timeoutMs?: number
}

export interface TermGatewayRunResult {
  status?: number | null
  stdout?: string | Uint8Array
  stderr?: string | Uint8Array
  error?: unknown
}

export interface TermGatewayRunOptions {
  timeoutMs: number
}

/** Injected runner port: receives the hc binary and an argv array, never a shell string. */
export type TermGatewayRunner = (
  binary: string,
  args: readonly string[],
  options: TermGatewayRunOptions,
) => TermGatewayRunResult | Promise<TermGatewayRunResult>

/** Resolve a binary name on PATH to its path, or null/undefined when absent. */
export type TermWhichFn = (name: string) => string | null | undefined

export interface TermGatewayDeps {
  runner?: TermGatewayRunner
  run?: TermGatewayRunner
  commandRunner?: TermGatewayRunner
  hcPath?: string
  whichFn?: TermWhichFn
  which?: TermWhichFn
  timeoutMs?: number
  now?: () => string
  ledgerPath?: string
  dataDir?: string
}

export interface TermGatewayProbe {
  present: boolean
  binary?: string
  missingBinary?: string
  hint?: string
}

export interface TermListEntry {
  id: string
  address?: string
  name?: string
  status?: string
  cwd?: string
  label?: string
  labels?: Record<string, string>
  pid?: number
  agent?: string
  exitCode?: number
  reason?: string
}

export interface TermListInput {
  name?: string
  label?: string
  status?: string
}

export interface TermRunInput {
  command?: string
  argv?: readonly string[]
  args?: readonly string[]
  name?: string
  cwd?: string
  label?: string
  bg?: boolean
}

export interface TermReadInput {
  id?: string
  lines?: number
}

export interface TermSendInput {
  id?: string
  text?: string
  wait?: boolean
  force?: boolean
}

export interface TermWaitInput {
  id?: string
  timeoutMs?: number
  children?: "any" | "all"
  marker?: string
  outputMarker?: string
}

export interface TermRefusalFields {
  error: string
  hint?: string
  kind?: string
  missingBinary?: string
  exitStatus?: number | null
}

export interface TermListResult extends Partial<TermRefusalFields> {
  ok: boolean
  terminals?: TermListEntry[]
  count?: number
}

export interface TermRunResult extends Partial<TermRefusalFields> {
  ok: boolean
  id?: string
  name?: string
  terminalStatus?: string
  ledgerRecorded?: boolean
  ledgerError?: string
}

export interface TermReadResult extends Partial<TermRefusalFields> {
  ok: boolean
  id?: string
  text?: string
  complete?: boolean
  how?: string
}

export interface TermSendResult extends Partial<TermRefusalFields> {
  ok: boolean
  id?: string
}

export interface TermWaitResult extends Partial<TermRefusalFields> {
  ok: boolean
  id?: string
  output?: string
  terminalStatus?: string
  exitCode?: number
  reason?: string
  ended?: boolean
  terminal?: string
}

/** The service object other lanes consume via ctx.services ("terminal-runtime" / "hc-client"). */
export interface TermGatewayPort {
  readonly ledgerPath?: string
  resolveBinary(): string | undefined
  probe(): TermGatewayProbe
  list(input?: TermListInput): Promise<TermListResult>
  run(input: TermRunInput): Promise<TermRunResult>
  read(input: TermReadInput): Promise<TermReadResult>
  send(input: TermSendInput): Promise<TermSendResult>
  wait(input: TermWaitInput): Promise<TermWaitResult>
  listOpenedTerminals(): TermLedgerEntry[]
  hasOpenedTerminal(id: string): boolean
  recordOpenedTerminal(entry: {
    id: string
    name?: string
    cwd?: string
    openedAt?: string
  }): TermLedgerFile | undefined
}

export interface TermGatewayFeatureDeps extends TermGatewayDeps {
  port?: TermGatewayPort
}

export interface HcReadResult {
  text: string
  terminalId?: string
  status?: string
  complete?: boolean
  how?: string
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_DETAIL_CHARS = 500
const MAX_OUTPUT_CHARS = 1_000_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function outputText(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  return ""
}

function trimmedField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function rawStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string") return value
  }
  return undefined
}

function numberField(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

function normalizeTimeout(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

/**
 * A token handed to hc as one argv element: the real risks are option
 * injection (a leading dash parsed as a flag by hc) and embedded control
 * characters. Whitespace is refused unless the caller allows it.
 */
function isSafeToken(value: unknown, allowSpaces = false): value is string {
  if (typeof value !== "string" || value === "" || value.startsWith("-")) return false
  if (value.includes("\0")) return false
  if (/[\u0000-\u001f\u007f]/.test(value)) return false
  if (!allowSpaces && /\s/.test(value)) return false
  return true
}

function isSafeText(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !value.includes("\0")
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

// Real hc 0.1.22 names the terminal key "address" (e.g. "t1") in ls, run and
// get output; it stays first so address wins when several id spellings coexist.
const ID_KEYS = ["address", "id", "terminalID", "terminalId", "terminal_id", "paneID", "paneId", "pane_id", "sessionID", "sessionId"] as const

function normalizeLabels(raw: Record<string, unknown>): Record<string, string> | undefined {
  const value = raw["labels"]
  if (!isRecord(value)) return undefined
  const labels: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string" && entry !== "") labels[key] = entry
    else if (typeof entry === "number" && Number.isFinite(entry)) labels[key] = String(entry)
  }
  return Object.keys(labels).length > 0 ? labels : undefined
}

function normalizeListEntry(raw: unknown): TermListEntry | undefined {
  if (!isRecord(raw)) return undefined
  const id = trimmedField(raw, ID_KEYS)
  if (id === undefined) return undefined
  const address = trimmedField(raw, ["address"])
  const name = trimmedField(raw, ["name", "title"])
  const status = trimmedField(raw, ["status", "state"])
  const cwd = trimmedField(raw, ["cwd", "directory", "worktree", "dir"])
  const labels = normalizeLabels(raw)
  const derivedLabel =
    labels !== undefined ? Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(",") : undefined
  const label = trimmedField(raw, ["label"]) ?? derivedLabel
  const pid = numberField(raw, ["pid"])
  const agent = trimmedField(raw, ["agent"])
  const exitCode = numberField(raw, ["exit_code", "exitCode"])
  const reason = trimmedField(raw, ["reason"])
  return {
    id,
    ...(address !== undefined ? { address } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

/**
 * Tolerant hc ls output parser. Accepts a JSON array, a wrapper object with
 * an array under terminals/panes/data/items/results/sessions/entries, a
 * single terminal object, JSON lines, or plain text lines (first token of
 * each line is the id). Unparseable input yields an empty list, never a throw.
 */
export function parseHcList(input: unknown): TermListEntry[] {
  if (typeof input === "string") {
    const trimmed = input.trim()
    if (trimmed === "") return []
    const parsed = tryParseJson(trimmed)
    if (parsed.ok) return parseHcList(parsed.value)
    const entries: TermListEntry[] = []
    for (const line of trimmed.split(/\r?\n/)) {
      const text = line.trim()
      if (text === "") continue
      const lineParsed = tryParseJson(text)
      if (lineParsed.ok) {
        const entry = normalizeListEntry(lineParsed.value)
        if (entry !== undefined) entries.push(entry)
        continue
      }
      const first = text.split(/\s+/)[0]
      if (first !== undefined && first !== "" && !first.startsWith("-")) entries.push({ id: first })
    }
    return entries
  }
  if (Array.isArray(input)) {
    return input.map((entry) => normalizeListEntry(entry)).filter((entry): entry is TermListEntry => entry !== undefined)
  }
  if (isRecord(input)) {
    for (const key of ["terminals", "panes", "data", "items", "results", "sessions", "entries"] as const) {
      const value = input[key]
      if (Array.isArray(value)) return parseHcList(value)
    }
    const single = normalizeListEntry(input)
    return single !== undefined ? [single] : []
  }
  return []
}

const READ_TEXT_KEYS = ["text", "output", "content", "contents", "body", "screen", "result", "value"] as const

function parseHcReadInner(input: unknown, depth: number): HcReadResult {
  if (typeof input === "string") {
    const parsed = tryParseJson(input.trim())
    if (parsed.ok && depth < 3) return parseHcReadInner(parsed.value, depth + 1)
    return { text: input }
  }
  if (Array.isArray(input)) {
    const parts: string[] = []
    for (const item of input) {
      if (typeof item === "string") parts.push(item)
      else if (isRecord(item)) parts.push(parseHcReadInner(item, depth + 1).text)
    }
    return { text: parts.join("\n") }
  }
  if (isRecord(input)) {
    const terminalId = trimmedField(input, ID_KEYS)
    const status = trimmedField(input, ["status", "state"])
    const complete = typeof input["complete"] === "boolean" ? input["complete"] : undefined
    const how = trimmedField(input, ["how"])
    const base: HcReadResult = {
      text: "",
      ...(terminalId !== undefined ? { terminalId } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(complete !== undefined ? { complete } : {}),
      ...(how !== undefined ? { how } : {}),
    }
    const direct = rawStringField(input, READ_TEXT_KEYS)
    if (direct !== undefined) return { ...base, text: direct }
    const lines = input["lines"]
    if (Array.isArray(lines)) {
      const parts = lines.filter((line): line is string => typeof line === "string")
      if (parts.length > 0) return { ...base, text: parts.join("\n") }
    }
    if (depth < 3) {
      for (const key of ["data", "result", "terminal"] as const) {
        const nested = input[key]
        if (isRecord(nested) || Array.isArray(nested) || typeof nested === "string") {
          const inner = parseHcReadInner(nested, depth + 1)
          return {
            text: inner.text,
            ...(inner.terminalId !== undefined ? { terminalId: inner.terminalId } : terminalId !== undefined ? { terminalId } : {}),
            ...(inner.status !== undefined ? { status: inner.status } : status !== undefined ? { status } : {}),
            ...(inner.complete !== undefined ? { complete: inner.complete } : complete !== undefined ? { complete } : {}),
            ...(inner.how !== undefined ? { how: inner.how } : how !== undefined ? { how } : {}),
          }
        }
      }
    }
    return base
  }
  if (typeof input === "number" || typeof input === "boolean") return { text: String(input) }
  return { text: "" }
}

/**
 * Tolerant hc read output parser. JSON shapes take text/output/content/
 * lines (and nested data/result/terminal wrappers); anything else is kept
 * as the raw text. Never throws.
 */
export function parseHcRead(input: unknown): HcReadResult {
  return parseHcReadInner(input, 0)
}

function extractRunId(stdout: string): string | undefined {
  const trimmed = stdout.trim()
  if (trimmed === "") return undefined
  const parsed = tryParseJson(trimmed)
  if (parsed.ok) {
    const entries = parseHcList(parsed.value)
    if (entries[0] !== undefined) return entries[0].id
    if (isRecord(parsed.value)) {
      const terminalValue = parsed.value["terminal"]
      if (typeof terminalValue === "string" && terminalValue.trim() !== "") return terminalValue.trim()
      for (const key of ["terminal", "data", "result"] as const) {
        const nested = parsed.value[key]
        if (isRecord(nested) || Array.isArray(nested)) {
          const nestedEntries = parseHcList(nested)
          if (nestedEntries[0] !== undefined) return nestedEntries[0].id
        }
      }
    }
    return undefined
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "")
  const first = lines[0]
  if (first !== undefined && !/\s/.test(first) && !first.startsWith("-") && !first.startsWith("{") && !first.startsWith("[")) {
    return first
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Opener ledger (the only durable state: <dataDir>/term/ledger.json)
// ---------------------------------------------------------------------------

export interface TermLedgerEntry {
  id: string
  openedAt: string
  name?: string
  cwd?: string
}

export interface TermLedgerFile {
  version: 1
  opened: TermLedgerEntry[]
}

export function termLedgerPath(dataDir: string): string {
  return join(dataDir, "term", "ledger.json")
}

function normalizeLedgerEntry(raw: unknown): TermLedgerEntry | undefined {
  if (!isRecord(raw)) return undefined
  const id = trimmedField(raw, ID_KEYS)
  if (id === undefined) return undefined
  const openedAt = rawStringField(raw, ["openedAt", "at", "createdAt"]) ?? ""
  const name = trimmedField(raw, ["name"])
  const cwd = trimmedField(raw, ["cwd", "directory"])
  return {
    id,
    openedAt,
    ...(name !== undefined ? { name } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  }
}

function normalizeLedger(raw: unknown): TermLedgerFile {
  let list: unknown[] = []
  if (Array.isArray(raw)) list = raw
  else if (isRecord(raw)) {
    for (const key of ["opened", "terminals", "entries"] as const) {
      const value = raw[key]
      if (Array.isArray(value)) {
        list = value
        break
      }
    }
  }
  const seen = new Set<string>()
  const opened: TermLedgerEntry[] = []
  for (const item of list) {
    const entry = normalizeLedgerEntry(item)
    if (entry === undefined || seen.has(entry.id)) continue
    seen.add(entry.id)
    opened.push(entry)
  }
  return { version: 1, opened }
}

/** Tolerant ledger read: a missing or corrupt file reads as an empty ledger. */
export function readTermLedger(ledgerPath: string): TermLedgerFile {
  return normalizeLedger(readJsonSafe<unknown>(ledgerPath))
}

export function listOpenedTerminals(ledgerPath: string): TermLedgerEntry[] {
  return [...readTermLedger(ledgerPath).opened]
}

export function hasOpenedTerminal(ledgerPath: string, id: string): boolean {
  if (typeof id !== "string" || id.trim() === "") return false
  return readTermLedger(ledgerPath).opened.some((entry) => entry.id === id)
}

/**
 * Records an opened terminal id (first record wins per id) via the kernel
 * atomic JSON writer. Callers must never pass command text here: the ledger
 * stores ids and open metadata only.
 */
export function recordOpenedTerminal(
  ledgerPath: string,
  entry: { id: string; name?: string; cwd?: string; openedAt?: string },
): TermLedgerFile {
  if (typeof entry?.id !== "string" || entry.id.trim() === "") {
    throw new DoriSdkError("usage", "recordOpenedTerminal requires a non-empty terminal id", {
      hint: "Pass the hc terminal id returned by term_run.",
    })
  }
  const current = readTermLedger(ledgerPath)
  if (current.opened.some((existing) => existing.id === entry.id)) return current
  const openedAt = typeof entry.openedAt === "string" && entry.openedAt !== "" ? entry.openedAt : new Date().toISOString()
  const next: TermLedgerFile = {
    version: 1,
    opened: [
      ...current.opened,
      {
        id: entry.id,
        openedAt,
        ...(typeof entry.name === "string" && entry.name.trim() !== "" ? { name: entry.name } : {}),
        ...(typeof entry.cwd === "string" && entry.cwd.trim() !== "" ? { cwd: entry.cwd } : {}),
      },
    ],
  }
  atomicWriteJson(ledgerPath, next, { mode: 0o600 })
  return next
}

// ---------------------------------------------------------------------------
// Default runner and PATH probe
// ---------------------------------------------------------------------------

function defaultPathWhich(name: string): string | null {
  try {
    const pathValue = typeof process.env["PATH"] === "string" ? process.env["PATH"] : ""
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

function defaultRunner(fallbackTimeoutMs: number): TermGatewayRunner {
  return (binary, args, options) => {
    try {
      const result = spawnSync(binary, [...args], {
        encoding: "utf8",
        shell: false,
        timeout: options.timeoutMs ?? fallbackTimeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return {
        status: typeof result.status === "number" ? result.status : null,
        stdout: String(result.stdout ?? ""),
        stderr: String(result.stderr ?? ""),
        ...(result.error !== undefined ? { error: result.error } : {}),
      }
    } catch (err) {
      return { status: null, stdout: "", stderr: "", error: err }
    }
  }
}

interface NormalizedRun {
  status?: number | null
  stdout: string
  stderr: string
  error?: string
}

function normalizeRun(raw: unknown): NormalizedRun {
  if (typeof raw === "string") return { status: 0, stdout: raw, stderr: "" }
  if (raw instanceof Uint8Array) return { status: 0, stdout: outputText(raw), stderr: "" }
  if (!isRecord(raw)) return { status: 0, stdout: "", stderr: "" }
  const error = raw["error"] !== undefined && raw["error"] !== null ? errorText(raw["error"]) : undefined
  const statusValue = raw["status"]
  return {
    status: typeof statusValue === "number" || statusValue === null ? statusValue : undefined,
    stdout: outputText(raw["stdout"]),
    stderr: outputText(raw["stderr"]),
    ...(error !== undefined ? { error } : {}),
  }
}

type InvokeOutcome =
  | { ok: true; stdout: string }
  | { ok: false; error: string; hint?: string; kind?: string; missingBinary?: string; exitStatus?: number | null }

export interface HcErrorShape {
  message: string
  hint?: string
  kind?: string
}

/**
 * Parses the real hc error envelope: JSON {"error":{hint,kind,message}} on
 * stderr with exit 3 and empty stdout. Returns undefined for plain text so
 * legacy stderr keeps the generic detail path. A first non-empty line alone
 * is also tried, mirroring hc writing one JSON line per error.
 */
export function parseHcError(text: string): HcErrorShape | undefined {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  const candidates = [trimmed, trimmed.split(/\r?\n/)[0] ?? ""]
  for (const candidate of candidates) {
    if (candidate === "") continue
    const parsed = tryParseJson(candidate)
    if (!parsed.ok || !isRecord(parsed.value)) continue
    const errorValue = parsed.value["error"]
    if (!isRecord(errorValue)) continue
    const message = trimmedField(errorValue, ["message"])
    if (message === undefined) continue
    const hint = trimmedField(errorValue, ["hint"])
    const kind = trimmedField(errorValue, ["kind"])
    return {
      message,
      ...(hint !== undefined ? { hint } : {}),
      ...(kind !== undefined ? { kind } : {}),
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Port implementation
// ---------------------------------------------------------------------------

export class LocalTermGatewayPort implements TermGatewayPort {
  readonly ledgerPath?: string
  private readonly runner: TermGatewayRunner
  private readonly hcPath?: string
  private readonly whichFn: TermWhichFn
  private readonly timeoutMs: number
  private readonly now: () => string

  constructor(deps: TermGatewayDeps = {}) {
    this.timeoutMs = normalizeTimeout(deps.timeoutMs, DEFAULT_TIMEOUT_MS)
    this.runner = deps.runner ?? deps.run ?? deps.commandRunner ?? defaultRunner(this.timeoutMs)
    this.hcPath = typeof deps.hcPath === "string" && deps.hcPath.trim() !== "" ? deps.hcPath.trim() : undefined
    this.whichFn = deps.whichFn ?? deps.which ?? defaultPathWhich
    this.now = deps.now ?? (() => new Date().toISOString())
    this.ledgerPath =
      deps.ledgerPath ?? (typeof deps.dataDir === "string" && deps.dataDir !== "" ? termLedgerPath(deps.dataDir) : undefined)
  }

  resolveBinary(): string | undefined {
    if (this.hcPath !== undefined) return this.hcPath
    try {
      const found = this.whichFn(HC_BINARY_NAME)
      return typeof found === "string" && found.trim() !== "" ? found.trim() : undefined
    } catch {
      return undefined
    }
  }

  probe(): TermGatewayProbe {
    const binary = this.resolveBinary()
    if (binary !== undefined) return { present: true, binary }
    return { present: false, missingBinary: HC_BINARY_NAME, hint: HC_INSTALL_HINT }
  }

  async list(input: TermListInput = {}): Promise<TermListResult> {
    for (const [key, value] of [["name", input.name], ["label", input.label], ["status", input.status]] as const) {
      if (value !== undefined && !isSafeToken(value)) {
        return { ok: false, error: `invalid ${key}: ${String(value)}`, hint: `Pass ${key} as a single token without spaces or a leading dash.` }
      }
    }
    // Real ls entries carry no labels, so a K=V label filter goes to hc
    // server-side (--label is repeatable on real hc); a bare label token keeps
    // the legacy local match against the entry label/labels fields.
    const label = input.label
    const labelFlag = label !== undefined && label.includes("=")
    const outcome = await this.invoke(labelFlag ? ["ls", "--label", label] : ["ls"], { includeDetail: true })
    if (!outcome.ok) return { ok: false, ...refusalFields(outcome) }
    let terminals = parseHcList(outcome.stdout)
    if (input.name !== undefined) terminals = terminals.filter((entry) => entry.name === input.name)
    if (label !== undefined && !labelFlag) {
      terminals = terminals.filter(
        (entry) =>
          entry.label === label ||
          (entry.labels !== undefined &&
            Object.entries(entry.labels).some(([key, value]) => `${key}=${value}` === label)),
      )
    }
    if (input.status !== undefined) terminals = terminals.filter((entry) => entry.status === input.status)
    return { ok: true, terminals, count: terminals.length }
  }

  async run(input: TermRunInput): Promise<TermRunResult> {
    const tokens = runTokens(input)
    if (!tokens.ok) return { ok: false, error: tokens.error, hint: tokens.hint }
    if (input.name !== undefined && !isSafeToken(input.name)) {
      return { ok: false, error: `invalid name: ${String(input.name)}`, hint: "Pass name as a single token without spaces or a leading dash." }
    }
    if (input.label !== undefined && !isSafeToken(input.label)) {
      return { ok: false, error: `invalid label: ${String(input.label)}`, hint: "Pass label as a single token without spaces or a leading dash." }
    }
    if (input.cwd !== undefined && !isSafeToken(input.cwd, true)) {
      return { ok: false, error: `invalid cwd: ${String(input.cwd)}`, hint: "Pass cwd as a directory path without a leading dash or control characters." }
    }
    const argv: string[] = [
      "run",
      ...(input.bg === true ? ["--bg"] : []),
      ...(input.name !== undefined ? ["--name", input.name] : []),
      ...(input.cwd !== undefined ? ["--cwd", input.cwd] : []),
      ...(input.label !== undefined ? ["--label", input.label] : []),
      ...tokens.values,
    ]
    // includeDetail false: hc errors must never echo the command back.
    const outcome = await this.invoke(argv, { includeDetail: false })
    if (!outcome.ok) return { ok: false, ...refusalFields(outcome) }
    const id = extractRunId(outcome.stdout)
    const parsed = parseHcList(outcome.stdout)[0]
    let ledgerRecorded = false
    let ledgerError: string | undefined
    if (id !== undefined && this.ledgerPath !== undefined) {
      try {
        recordOpenedTerminal(this.ledgerPath, {
          id,
          ...(input.name !== undefined ? { name: input.name } : parsed?.name !== undefined ? { name: parsed.name } : {}),
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          openedAt: this.now(),
        })
        ledgerRecorded = true
      } catch (err) {
        ledgerError = errorText(err)
      }
    }
    return {
      ok: true,
      ...(id !== undefined ? { id } : {}),
      ...(input.name !== undefined ? { name: input.name } : parsed?.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed?.status !== undefined ? { terminalStatus: parsed.status } : {}),
      ledgerRecorded,
      ...(ledgerError !== undefined ? { ledgerError } : {}),
    }
  }

  async read(input: TermReadInput): Promise<TermReadResult> {
    if (!isSafeToken(input?.id)) {
      return { ok: false, error: `invalid terminal id: ${String(input?.id ?? "")}`, hint: "Pass id as the hc terminal id from term_list, as a single token without spaces or a leading dash." }
    }
    const id: string = input.id
    if (input.lines !== undefined && !(typeof input.lines === "number" && Number.isFinite(input.lines) && input.lines > 0)) {
      return { ok: false, id, error: `invalid lines: ${String(input.lines)}`, hint: "Pass lines as a positive number of trailing lines to return." }
    }
    // --json asks real hc for the structured {complete,how,text} result; the
    // line slice stays local because hc --lines means history above the screen.
    const outcome = await this.invoke(["read", id, "--json"], { includeDetail: true })
    if (!outcome.ok) return { ok: false, id, ...refusalFields(outcome) }
    const parsed = parseHcRead(truncate(outcome.stdout, MAX_OUTPUT_CHARS))
    let text = parsed.text
    if (input.lines !== undefined) {
      const all = text.split(/\r?\n/)
      text = all.slice(-Math.floor(input.lines)).join("\n")
    }
    return {
      ok: true,
      id: parsed.terminalId ?? id,
      text,
      ...(parsed.complete !== undefined ? { complete: parsed.complete } : {}),
      ...(parsed.how !== undefined ? { how: parsed.how } : {}),
    }
  }

  async send(input: TermSendInput): Promise<TermSendResult> {
    if (!isSafeToken(input?.id)) {
      return { ok: false, error: `invalid terminal id: ${String(input?.id ?? "")}`, hint: "Pass id as the hc terminal id from term_list, as a single token without spaces or a leading dash." }
    }
    const id: string = input.id
    if (!isSafeText(input.text)) {
      return { ok: false, id, error: "term_send requires text", hint: "Pass text as a non-empty string to send to the terminal." }
    }
    const argv: string[] = [
      "send",
      ...(input.wait === true ? ["--wait"] : []),
      ...(input.force === true ? ["--force"] : []),
      id,
      input.text,
    ]
    // includeDetail false: hc output must never echo the sent text back.
    const outcome = await this.invoke(argv, { includeDetail: false })
    if (!outcome.ok) return { ok: false, id, ...refusalFields(outcome) }
    return { ok: true, id }
  }

  async wait(input: TermWaitInput): Promise<TermWaitResult> {
    if (!isSafeToken(input?.id)) {
      return { ok: false, error: `invalid terminal id: ${String(input?.id ?? "")}`, hint: "Pass id as the hc terminal id from term_list, as a single token without spaces or a leading dash." }
    }
    const id: string = input.id
    if (input.children !== undefined && input.children !== "any" && input.children !== "all") {
      return { ok: false, id, error: `invalid children: ${String(input.children)}`, hint: "Pass children as either any or all." }
    }
    const marker = input.marker ?? input.outputMarker
    if (marker !== undefined && !isSafeToken(marker, true)) {
      return { ok: false, id, error: `invalid marker: ${String(marker)}`, hint: "Pass marker without a leading dash or control characters." }
    }
    if (input.timeoutMs !== undefined && !(typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0)) {
      return { ok: false, id, error: `invalid timeoutMs: ${String(input.timeoutMs)}`, hint: "Pass timeoutMs as a positive number of milliseconds bounding the hc wait." }
    }
    // Real hc wait checks in after --timeout seconds (default 180) and exits 0
    // with reason "timeout"; without it the runner timeout would kill hc first
    // (measured live as spawnSync ETIMEDOUT). Pass the bound to hc and give the
    // runner a grace buffer so the check-in JSON arrives before any kill.
    const effectiveTimeoutMs = normalizeTimeout(input.timeoutMs, this.timeoutMs)
    const argv: string[] = [
      "wait",
      ...(input.children !== undefined ? ["--children", input.children] : []),
      ...(marker !== undefined ? ["--output", marker] : []),
      "--timeout",
      String(Math.max(1, Math.ceil(effectiveTimeoutMs / 1000))),
      id,
    ]
    const outcome = await this.invoke(argv, { includeDetail: true, timeoutMs: effectiveTimeoutMs + 5000 })
    if (!outcome.ok) return { ok: false, id, ...refusalFields(outcome) }
    const output = truncate(outcome.stdout.trim(), MAX_OUTPUT_CHARS)
    let terminalStatus: string | undefined
    let exitCode: number | undefined
    let reason: string | undefined
    let ended: boolean | undefined
    let terminal: string | undefined
    const parsed = tryParseJson(output)
    if (parsed.ok && isRecord(parsed.value)) {
      terminalStatus = trimmedField(parsed.value, ["status", "state"])
      exitCode = numberField(parsed.value, ["exitCode", "exit_code", "code"])
      reason = trimmedField(parsed.value, ["reason"])
      ended = typeof parsed.value["ended"] === "boolean" ? parsed.value["ended"] : undefined
      terminal = trimmedField(parsed.value, ["terminal", "address"])
    }
    return {
      ok: true,
      id,
      output,
      ...(terminalStatus !== undefined ? { terminalStatus } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(ended !== undefined ? { ended } : {}),
      ...(terminal !== undefined ? { terminal } : {}),
    }
  }

  listOpenedTerminals(): TermLedgerEntry[] {
    return this.ledgerPath !== undefined ? listOpenedTerminals(this.ledgerPath) : []
  }

  hasOpenedTerminal(id: string): boolean {
    return this.ledgerPath !== undefined ? hasOpenedTerminal(this.ledgerPath, id) : false
  }

  recordOpenedTerminal(entry: { id: string; name?: string; cwd?: string; openedAt?: string }): TermLedgerFile | undefined {
    if (this.ledgerPath === undefined) return undefined
    return recordOpenedTerminal(this.ledgerPath, { ...entry, openedAt: entry.openedAt ?? this.now() })
  }

  private async invoke(
    argv: readonly string[],
    opts: { includeDetail: boolean; timeoutMs?: number },
  ): Promise<InvokeOutcome> {
    const binary = this.resolveBinary()
    if (binary === undefined) {
      return { ok: false, error: HC_MISSING_ERROR, hint: HC_INSTALL_HINT, missingBinary: HC_BINARY_NAME }
    }
    const timeoutMs = normalizeTimeout(opts.timeoutMs, this.timeoutMs)
    let raw: unknown
    try {
      raw = await this.runner(binary, [...argv], { timeoutMs })
    } catch (err) {
      return { ok: false, error: `hc failed: ${errorText(err)}` }
    }
    const result = normalizeRun(raw)
    const hcError = parseHcError(result.stderr)
    if (hcError !== undefined) {
      return {
        ok: false,
        error: hcError.message,
        ...(hcError.hint !== undefined ? { hint: hcError.hint } : {}),
        ...(hcError.kind !== undefined ? { kind: hcError.kind } : {}),
        ...(typeof result.status === "number" ? { exitStatus: result.status } : {}),
      }
    }
    const detail = truncate((result.stderr.trim() !== "" ? result.stderr : result.stdout).trim(), MAX_DETAIL_CHARS)
    const detailSuffix = opts.includeDetail && detail !== "" ? `: ${detail}` : ""
    if (result.error !== undefined) {
      return { ok: false, error: `hc failed: ${result.error}${detailSuffix}` }
    }
    if (typeof result.status === "number" && result.status !== 0) {
      return { ok: false, error: `hc exited ${result.status}${detailSuffix}`, exitStatus: result.status }
    }
    if (result.status === null) {
      return { ok: false, error: `hc terminated without an exit status${detailSuffix}`, exitStatus: null }
    }
    return { ok: true, stdout: result.stdout }
  }
}

function refusalFields(outcome: Exclude<InvokeOutcome, { ok: true }>): TermRefusalFields {
  return {
    error: outcome.error,
    ...(outcome.hint !== undefined ? { hint: outcome.hint } : {}),
    ...(outcome.kind !== undefined ? { kind: outcome.kind } : {}),
    ...(outcome.missingBinary !== undefined ? { missingBinary: outcome.missingBinary } : {}),
    ...(outcome.exitStatus !== undefined ? { exitStatus: outcome.exitStatus } : {}),
  }
}

function runTokens(input: TermRunInput): { ok: true; values: string[] } | { ok: false; error: string; hint: string } {
  const hint = "Pass command as a non-empty string (optionally with args), or argv as a non-empty array of strings."
  if (input?.argv !== undefined) {
    if (!Array.isArray(input.argv) || input.argv.length === 0 || input.argv.some((token) => !isSafeText(token))) {
      return { ok: false, error: "term_run requires argv as a non-empty array of non-empty strings", hint }
    }
    return { ok: true, values: [...input.argv] }
  }
  if (!isSafeText(input?.command)) {
    return { ok: false, error: "term_run requires command", hint }
  }
  if (input.args !== undefined) {
    if (!Array.isArray(input.args) || input.args.some((token) => typeof token !== "string" || token.includes("\0"))) {
      return { ok: false, error: "term_run args must be an array of strings", hint }
    }
    return { ok: true, values: [input.command, ...input.args] }
  }
  return { ok: true, values: [input.command] }
}

export function createTermGatewayPort(deps: TermGatewayDeps = {}): TermGatewayPort {
  return new LocalTermGatewayPort(deps)
}

export function parseTermGatewayConfig(input: unknown): TermGatewayConfig {
  if (!isRecord(input)) return {}
  const hcPath = trimmedField(input, ["hcPath"])
  const timeoutMs = numberField(input, ["timeoutMs"])
  return {
    ...(hcPath !== undefined ? { hcPath } : {}),
    ...(timeoutMs !== undefined && timeoutMs > 0 ? { timeoutMs: Math.floor(timeoutMs) } : {}),
  }
}

// ---------------------------------------------------------------------------
// Microlith
// ---------------------------------------------------------------------------

function stringArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === "string") return value
  }
  return undefined
}

function numberArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function stringArrayArg(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key]
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined
  return value.filter((item): item is string => typeof item === "string")
}

// ---------------------------------------------------------------------------
// doriterm MCP claim (W5c): one in-process tool inside the doriterm server,
// mirroring the lsp server record shape (type local plus command). The tool
// dispatches to the existing port above; read/act scope checks run here,
// before any port call, so a refused scope never reaches the hc runner.
// ---------------------------------------------------------------------------

export type DoritermMcpOp = (typeof DORITERM_MCP_OPS)[number]
export type DoritermMcpScope = (typeof DORITERM_MCP_SCOPES)[number]

export interface DoritermMcpRefusal {
  ok: boolean
  error: string
  hint?: string
  requiredScope?: DoritermMcpScope
}

export type DoritermMcpResult =
  | TermListResult
  | TermRunResult
  | TermReadResult
  | TermSendResult
  | TermWaitResult
  | DoritermMcpRefusal

const DORITERM_READ_OPS: readonly DoritermMcpOp[] = ["list", "read"]
const DORITERM_ACT_OPS: readonly DoritermMcpOp[] = ["run", "send", "wait"]

function doritermScopeRefusal(op: DoritermMcpOp): DoritermMcpRefusal {
  if ((DORITERM_ACT_OPS as readonly string[]).includes(op)) {
    return {
      ok: false,
      error: `doriterm_term op "${op}" requires scope "act"`,
      hint: 'Pass scope "act" for run, send and wait; scope "read" allows only list and read.',
      requiredScope: "act",
    }
  }
  return {
    ok: false,
    error: `doriterm_term op "${op}" requires scope "read" or "act"`,
    hint: 'Pass scope "read" or "act"; scope "read" allows only list and read, and run, send and wait require "act".',
  }
}

export async function executeDoritermMcpOp(
  port: TermGatewayPort,
  args: Record<string, unknown>,
): Promise<DoritermMcpResult> {
  const opRaw = args["op"]
  if (typeof opRaw !== "string" || !(DORITERM_MCP_OPS as readonly string[]).includes(opRaw)) {
    return {
      ok: false,
      error: `unknown op: ${String(opRaw)}`,
      hint: "Pass op as one of list, run, read, send, wait.",
    }
  }
  const op: DoritermMcpOp = opRaw as DoritermMcpOp
  const scopeRaw = args["scope"]
  const scope: DoritermMcpScope | undefined =
    scopeRaw === "read" || scopeRaw === "act" ? scopeRaw : undefined
  if ((DORITERM_READ_OPS as readonly string[]).includes(op)) {
    if (scope === undefined) return doritermScopeRefusal(op)
  } else if (scope !== "act") {
    return doritermScopeRefusal(op)
  }

  if (op === "list") {
    return port.list({
      ...(stringArg(args, "name") !== undefined ? { name: stringArg(args, "name") } : {}),
      ...(stringArg(args, "label") !== undefined ? { label: stringArg(args, "label") } : {}),
      ...(stringArg(args, "status") !== undefined ? { status: stringArg(args, "status") } : {}),
    })
  }
  if (op === "run") {
    const argv = stringArrayArg(args, "argv")
    const extraArgs = stringArrayArg(args, "args")
    return port.run({
      ...(stringArg(args, "command") !== undefined ? { command: stringArg(args, "command") } : {}),
      ...(argv !== undefined ? { argv } : {}),
      ...(extraArgs !== undefined ? { args: extraArgs } : {}),
      ...(stringArg(args, "name") !== undefined ? { name: stringArg(args, "name") } : {}),
      ...(stringArg(args, "cwd") !== undefined ? { cwd: stringArg(args, "cwd") } : {}),
      ...(stringArg(args, "label") !== undefined ? { label: stringArg(args, "label") } : {}),
      ...(args["bg"] === true ? { bg: true } : {}),
    })
  }
  if (op === "read") {
    return port.read({
      ...(stringArg(args, "id", "terminalId") !== undefined ? { id: stringArg(args, "id", "terminalId") } : {}),
      ...(numberArg(args, "lines") !== undefined ? { lines: numberArg(args, "lines") } : {}),
    })
  }
  if (op === "send") {
    return port.send({
      ...(stringArg(args, "id", "terminalId") !== undefined ? { id: stringArg(args, "id", "terminalId") } : {}),
      ...(stringArg(args, "text") !== undefined ? { text: stringArg(args, "text") } : {}),
      ...(args["wait"] === true ? { wait: true } : {}),
      ...(args["force"] === true ? { force: true } : {}),
    })
  }
  const children = stringArg(args, "children")
  return port.wait({
    ...(stringArg(args, "id", "terminalId") !== undefined ? { id: stringArg(args, "id", "terminalId") } : {}),
    ...(numberArg(args, "timeoutMs") !== undefined ? { timeoutMs: numberArg(args, "timeoutMs") } : {}),
    ...(children === "any" || children === "all" ? { children } : children !== undefined ? { children: children as "any" | "all" } : {}),
    ...(stringArg(args, "marker", "outputMarker") !== undefined ? { marker: stringArg(args, "marker", "outputMarker") } : {}),
  })
}

export function createDoritermMcpTool(getPort: () => TermGatewayPort): V1ToolDefinition {
  return {
    description:
      "Single doriterm MCP tool over hc terminals. Pass op (list, run, read, send, wait) plus that op arguments and a scope. Scope read allows only list and read; run, send and wait require scope act. The scope check runs before any hc spawn.",
    args: {
      op: { type: "string", enum: [...DORITERM_MCP_OPS] },
      scope: { type: "string", enum: [...DORITERM_MCP_SCOPES] },
      name: { type: "string" },
      label: { type: "string" },
      status: { type: "string" },
      command: { type: "string" },
      argv: { type: "array" },
      args: { type: "array" },
      cwd: { type: "string" },
      bg: { type: "boolean" },
      id: { type: "string" },
      terminalId: { type: "string" },
      lines: { type: "number" },
      text: { type: "string" },
      wait: { type: "boolean" },
      force: { type: "boolean" },
      timeoutMs: { type: "number" },
      children: { type: "string", enum: ["any", "all"] },
      marker: { type: "string" },
      outputMarker: { type: "string" },
    },
    async execute(args) {
      return executeDoritermMcpOp(getPort(), args)
    },
  }
}

export type DoritermMcpExistsFn = (path: string) => boolean

export const DORITERM_MCP_DIST_FILENAME = "doriterm-server.js"
export const DORITERM_MCP_SRC_FILENAME = "doriterm-server.ts"

/**
 * Resolves the stdio command that runs the doriterm MCP server.
 * Prefers the built sibling next to this module (dist layout, where
 * build:mcp emits doriterm-server.js), then the source entrypoint at
 * ../mcp/doriterm-server.ts relative to src/features. When neither
 * candidate exists, the source path is still returned as the documented
 * fallback so the registration shape stays stable in dev layouts.
 */
export function resolveDoritermMcpCommand(
  importMetaUrl: string,
  existsFn: DoritermMcpExistsFn = existsSync,
): string[] {
  const moduleDir = doritermModuleDir(importMetaUrl)
  const distCandidate = join(moduleDir, DORITERM_MCP_DIST_FILENAME)
  if (doritermCandidateExists(existsFn, distCandidate)) return ["bun", "run", distCandidate]
  const srcCandidate = join(moduleDir, "..", "mcp", DORITERM_MCP_SRC_FILENAME)
  if (doritermCandidateExists(existsFn, srcCandidate)) return ["bun", "run", srcCandidate]
  return ["bun", "run", srcCandidate]
}

function doritermModuleDir(importMetaUrl: string): string {
  try {
    return dirname(fileURLToPath(importMetaUrl))
  } catch {
    return dirname(importMetaUrl.replace(/^file:\/\//, ""))
  }
}

function doritermCandidateExists(existsFn: DoritermMcpExistsFn, candidate: string): boolean {
  try {
    return existsFn(candidate)
  } catch {
    return false
  }
}

export function createTermGatewayFeature(deps: TermGatewayFeatureDeps = {}): MicroFeature<TermGatewayConfig> {
  let port: TermGatewayPort = deps.port ?? createTermGatewayPort(deps)

  const tools: Record<string, V1ToolDefinition> = {
    term_list: {
      description:
        "List hc terminals (hc ls) as normalized entries with id, name, status, cwd, label and pid. Refuses with an install hint when the hc binary is absent.",
      args: {
        name: { type: "string" },
        label: { type: "string" },
        status: { type: "string" },
      },
      async execute(args) {
        return port.list({
          ...(stringArg(args, "name") !== undefined ? { name: stringArg(args, "name") } : {}),
          ...(stringArg(args, "label") !== undefined ? { label: stringArg(args, "label") } : {}),
          ...(stringArg(args, "status") !== undefined ? { status: stringArg(args, "status") } : {}),
        })
      },
    },
    term_run: {
      description:
        "Start a command in a new hc terminal (hc run) and record its id in the opener ledger under dataDir/term/ledger.json. The command is passed as argv only and is never echoed in the result or stored in the ledger.",
      args: {
        command: { type: "string" },
        argv: { type: "array" },
        args: { type: "array" },
        name: { type: "string" },
        cwd: { type: "string" },
        label: { type: "string" },
        bg: { type: "boolean" },
      },
      async execute(args) {
        const argv = stringArrayArg(args, "argv")
        const extraArgs = stringArrayArg(args, "args")
        return port.run({
          ...(stringArg(args, "command") !== undefined ? { command: stringArg(args, "command") } : {}),
          ...(argv !== undefined ? { argv } : {}),
          ...(extraArgs !== undefined ? { args: extraArgs } : {}),
          ...(stringArg(args, "name") !== undefined ? { name: stringArg(args, "name") } : {}),
          ...(stringArg(args, "cwd") !== undefined ? { cwd: stringArg(args, "cwd") } : {}),
          ...(stringArg(args, "label") !== undefined ? { label: stringArg(args, "label") } : {}),
          ...(args["bg"] === true ? { bg: true } : {}),
        })
      },
    },
    term_read: {
      description:
        "Read output from an hc terminal (hc read). Returns the terminal text; lines optionally limits the result to the last N lines.",
      args: {
        id: { type: "string" },
        terminalId: { type: "string" },
        lines: { type: "number" },
      },
      async execute(args) {
        return port.read({
          ...(stringArg(args, "id", "terminalId") !== undefined ? { id: stringArg(args, "id", "terminalId") } : {}),
          ...(numberArg(args, "lines") !== undefined ? { lines: numberArg(args, "lines") } : {}),
        })
      },
    },
    term_send: {
      description:
        "Send text to an hc terminal (hc send, optional --wait/--force). The sent text is passed as one argv element and is never echoed in the result.",
      args: {
        id: { type: "string" },
        terminalId: { type: "string" },
        text: { type: "string" },
        wait: { type: "boolean" },
        force: { type: "boolean" },
      },
      async execute(args) {
        return port.send({
          ...(stringArg(args, "id", "terminalId") !== undefined ? { id: stringArg(args, "id", "terminalId") } : {}),
          ...(stringArg(args, "text") !== undefined ? { text: stringArg(args, "text") } : {}),
          ...(args["wait"] === true ? { wait: true } : {}),
          ...(args["force"] === true ? { force: true } : {}),
        })
      },
    },
    term_wait: {
      description:
        "Wait for an hc terminal to finish (hc wait, optional --children any/all and --output marker). timeoutMs is passed to hc as --timeout seconds (rounded up) with a runner grace buffer, so a check-in timeout returns reason timeout instead of a killed spawn.",
      args: {
        id: { type: "string" },
        terminalId: { type: "string" },
        timeoutMs: { type: "number" },
        children: { type: "string", enum: ["any", "all"] },
        marker: { type: "string" },
        outputMarker: { type: "string" },
      },
      async execute(args) {
        const children = stringArg(args, "children")
        return port.wait({
          ...(stringArg(args, "id", "terminalId") !== undefined ? { id: stringArg(args, "id", "terminalId") } : {}),
          ...(numberArg(args, "timeoutMs") !== undefined ? { timeoutMs: numberArg(args, "timeoutMs") } : {}),
          ...(children === "any" || children === "all" ? { children } : children !== undefined ? { children: children as "any" | "all" } : {}),
          ...(stringArg(args, "marker", "outputMarker") !== undefined ? { marker: stringArg(args, "marker", "outputMarker") } : {}),
        })
      },
    },
  }

  return defineFeature<TermGatewayConfig>({
    name: "term-gateway",
    apiVersion: 1,
    provides: [...TERM_GATEWAY_SERVICE_KEYS],
    claims: { tools: [...TERM_GATEWAY_TOOLS], mcps: [...TERM_GATEWAY_MCPS] },
    configSchema: { parse: parseTermGatewayConfig },
    init(ctx: FeatureContext<TermGatewayConfig>) {
      if (deps.port === undefined) {
        const config = parseTermGatewayConfig(ctx.config ?? {})
        port = createTermGatewayPort({
          ...deps,
          hcPath: deps.hcPath ?? config.hcPath,
          timeoutMs: deps.timeoutMs ?? config.timeoutMs,
          ledgerPath: deps.ledgerPath ?? termLedgerPath(ctx.paths.dataDir),
        })
      }
      ctx.services.set("terminal-runtime", port)
      ctx.services.set("hc-client", port)
      return {
        tools,
        mcps: {
          doriterm: {
            type: "local",
            command: resolveDoritermMcpCommand(import.meta.url),
            tools: {
              doriterm_term: createDoritermMcpTool(() => port),
            },
          },
        },
      }
    },
  })
}
