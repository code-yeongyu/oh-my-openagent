import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  buildRemoteArgv,
  netForwardsPath,
  parseRemoteExecConfig,
  readNetForwards,
  REMOTE_EXEC_SERVICE_KEY,
  type RemoteExecConfig,
  type RemoteExecKind,
  type RemoteExecPort,
  type RemoteExecRemoteConfig,
  type RemoteExecResult,
  type RemoteExecSpawnPort,
} from "./remote-exec.ts"

// fleet (Wave 6 W6b, K6): fanout and roster stats over the remotes owned by
// the remote-exec microlith. Fleet owns no transport of its own. Execution
// goes through an injected per-target executor port, and the remote-exec
// service registered in ctx.services under "remote-exec" (the same port
// object remote-exec also registers as "file-refs" and "port-forward") is
// soft-probed at call time on every tool invocation. Factory deps win over
// the service: an injected executorPort, remoteExecPort, or spawnPort is
// always preferred. When no executor is reachable at all, results say so
// honestly and nothing is reported as a success.
//
// Executor port contract (the bunshin lane codes against this exact shape):
//   type FleetExecutorPort = (
//     input: FleetExecutorInput,
//   ) => FleetExecutorResult | Promise<FleetExecutorResult>
//   FleetExecutorInput = {
//     remote: string                 // configured remote NAME only
//     argv: readonly string[]        // argv array, never a shell string
//     timeoutMs?: number             // per-target timeout budget
//   }
//   FleetExecutorResult = {
//     ok: boolean
//     exitStatus?: number | null
//     stdout?: string                // executor-level output (fleet fanout
//     stderr?: string                //  outcomes deliberately omit bodies)
//     error?: string
//     code?: string
//     timedOut?: boolean
//   }
// The executor may also throw; fleet catches throws and classifies them.
// An executor result (or throw) whose code or error text reports a timeout
// classifies as rejected with reason "timeout".
//
// Probe port contract:
//   type FleetProbePort = (
//     input: { remote: string; timeoutMs?: number },
//   ) => FleetProbeVerdict | boolean | { online?: boolean; probe?: "online" | "offline" | "unavailable"; ok?: boolean } | Promise<...same...>
// Default probe when no probe port is injected: one executor call with
// argv ["true"] for that remote (through the remote-exec port when the
// service is used, so the probe is spawn-based under the hood). That means
// a default-probed fanout spends one extra executor call per unique target
// before the real op; inject a probePort to separate probe traffic from op
// traffic. Probe verdicts: online proceeds to execution, offline skips the
// target before any execution, unavailable (no probe port and no executor)
// proceeds to the executor attempt, which then refuses as
// executor_unavailable. A throwing probe port counts as offline.
//
// Roster resolution order: factory deps remotes/roster, then the parsed
// fleet config remotes (same array shape remote-exec parses), then the
// remote-exec service at call time (detailed roster methods first, then
// name-only methods). Tool results carry remote names and kinds only: host
// and binary values from config never appear in fleet_list or fleet_stats
// results, and fanout outcome reasons are scrubbed of configured host and
// binary values before they leave this module. Fanout outcomes are
// classification-only records; remote stdout and stderr bodies are not
// copied into them.
//
// Fanout classification (exact): fulfilled (executor ok), rejected
// (executor refused, errored, timed out, unknown target, invalid target,
// or no executor reachable), skipped with reason "offline" (probe failed
// before exec), skipped with reason "duplicate" (same target name again in
// one call; never executed or probed a second time), and skipped with
// reason "cancelled" (signal flipped before dispatch; the result carries
// cancelled: true and never claims success for the unfinished fanout).
// Duplicate handling preserves first-occurrence order. Stats counters are
// in-memory only and ephemeral: they live in this feature instance and are
// lost on reload.

export const FLEET_TOOLS = ["fleet_list", "fleet_fanout", "fleet_stats"] as const

export type FleetToolName = (typeof FLEET_TOOLS)[number]

export const FLEET_SERVICE_KEY = "fleet"

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_REASON_CHARS = 500
const MAX_OUTPUT_CHARS = 1_000_000
const CONTROL_RE = /[\u0000-\u001f\u007f]/
const SHELL_SINGLE_RE = /[\s;|&$`<>\\]/
const CODE_RE = /^[A-Za-z0-9_-]{1,64}$/
const TIMEOUT_RE = /timed?\s*out|ETIMEDOUT/i

export type FleetRemoteKind = RemoteExecKind | "unknown"

export type FleetProbeVerdict = "online" | "offline" | "unavailable"

export interface FleetProbeInput {
  remote: string
  timeoutMs?: number
}

export interface FleetProbeObject {
  online?: boolean
  probe?: FleetProbeVerdict
  ok?: boolean
  status?: string
}

export type FleetProbePort = (
  input: FleetProbeInput,
) =>
  | FleetProbeVerdict
  | boolean
  | FleetProbeObject
  | Promise<FleetProbeVerdict | boolean | FleetProbeObject>

export interface FleetExecutorInput {
  remote: string
  argv: readonly string[]
  timeoutMs?: number
}

export interface FleetExecutorResult {
  ok: boolean
  exitStatus?: number | null
  stdout?: string
  stderr?: string
  error?: string
  code?: string
  timedOut?: boolean
}

export type FleetExecutorPort = (
  input: FleetExecutorInput,
) => FleetExecutorResult | Promise<FleetExecutorResult>

/**
 * Structural view of the remote-exec service port fleet consumes. The real
 * RemoteExecPort satisfies this shape; extra roster and forward listing
 * methods are optional and probed softly.
 */
export interface FleetRemoteExecPortLike {
  exec(input: { remote?: unknown; argv?: unknown }): RemoteExecResult | Promise<RemoteExecResult>
  configuredRemoteNames?: () => readonly string[] | Promise<readonly string[]>
  listRemotes?: () => readonly unknown[] | Promise<readonly unknown[]>
  listRemotesDetailed?: () => readonly unknown[] | Promise<readonly unknown[]>
  getRemotes?: () => readonly unknown[] | Promise<readonly unknown[]>
  remotes?: readonly unknown[]
  configuredRemotes?: readonly unknown[]
  listForwards?: () => readonly unknown[] | Promise<readonly unknown[]>
  forwards?: (() => readonly unknown[] | Promise<readonly unknown[]>) | readonly unknown[]
}

export interface FleetFanoutInput {
  targets?: unknown
  op?: unknown
  argv?: unknown
  args?: unknown
  timeoutMs?: unknown
  signal?: unknown
}

export type FleetOutcomeStatus = "fulfilled" | "rejected" | "skipped"

export interface FleetFanoutOutcome {
  remote: string
  status: FleetOutcomeStatus
  reason?: string
  code?: string
  exitStatus?: number | null
}

export interface FleetFanoutTallies {
  fulfilled: number
  rejected: number
  skipped: number
}

export interface FleetFanoutResult {
  ok: boolean
  cancelled: boolean
  outcomes: FleetFanoutOutcome[]
  tallies: FleetFanoutTallies
  total: number
  configuredRemotes: string[]
  error?: string
  code?: string
  hint?: string
  kind?: string
}

export interface FleetRemoteListEntry {
  name: string
  kind: FleetRemoteKind
  probe: FleetProbeVerdict
}

export interface FleetListResult {
  remotes: FleetRemoteListEntry[]
  configuredRemotes: string[]
  remoteExecAvailable: boolean
}

export interface FleetLastFanout {
  tallies: FleetFanoutTallies
  total: number
  cancelled: boolean
}

export interface FleetStatsRemote {
  name: string
  kind: FleetRemoteKind
  probe: FleetProbeVerdict
  fanout: FleetFanoutTallies
  lastFanout: FleetFanoutTallies | null
  forwards: number | null
}

export interface FleetStatsResult {
  remotes: FleetStatsRemote[]
  configuredRemotes: string[]
  remoteExecAvailable: boolean
  probeAvailable: boolean
  lastFanout: FleetLastFanout | null
  ephemeral: true
}

export interface FleetPort {
  list(): Promise<FleetListResult>
  fanout(input: FleetFanoutInput): Promise<FleetFanoutResult>
  stats(): Promise<FleetStatsResult>
}

export interface FleetDeps {
  executorPort?: FleetExecutorPort
  executor?: FleetExecutorPort
  runOnRemote?: FleetExecutorPort
  remoteExecPort?: FleetRemoteExecPortLike
  remoteExec?: FleetRemoteExecPortLike
  spawnPort?: RemoteExecSpawnPort
  spawn?: RemoteExecSpawnPort
  runner?: RemoteExecSpawnPort
  probePort?: FleetProbePort
  probe?: FleetProbePort
  remotes?: readonly RemoteExecRemoteConfig[]
  roster?: readonly RemoteExecRemoteConfig[]
  config?: unknown
  timeoutMs?: number
  sshBinary?: string
  hcBinary?: string
  dataDir?: string
  forwardsPath?: string
  ledgerPath?: string
  countForwards?: (remote: string) => number | Promise<number>
  forwardCounts?: Record<string, number> | ((remote: string) => number | Promise<number>)
}

export interface FleetPortDeps extends FleetDeps {
  serviceResolver?: () => unknown
  services?: Map<string, unknown>
}

export type FleetFeatureDeps = FleetPortDeps

interface RosterEntry {
  name: string
  kind: FleetRemoteKind
  host?: string
  binary?: string
}

interface RuntimeContext {
  roster: RosterEntry[]
  executor?: FleetExecutorPort
  probePort?: FleetProbePort
  service: unknown
  remoteExecAvailable: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  if (isRecord(err)) {
    const message = err["message"]
    if (typeof message === "string" && message !== "") return message
  }
  return String(err)
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function safeCode(value: unknown): string | undefined {
  return typeof value === "string" && CODE_RE.test(value) ? value : undefined
}

function decodeText(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  return ""
}

function isSafeRemoteName(name: string): boolean {
  return (
    name !== "" &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !CONTROL_RE.test(name) &&
    !/\s/.test(name)
  )
}

function isTimeoutText(text: string): boolean {
  return TIMEOUT_RE.test(text)
}

function isTimeoutResult(result: FleetExecutorResult): boolean {
  if (result.timedOut === true) return true
  if (result.code !== undefined && (result.code === "timeout" || result.code === "timed_out")) return true
  return result.error !== undefined && isTimeoutText(result.error)
}

function zeroTallies(): FleetFanoutTallies {
  return { fulfilled: 0, rejected: 0, skipped: 0 }
}

function talliesOf(outcomes: readonly FleetFanoutOutcome[]): FleetFanoutTallies {
  const tallies = zeroTallies()
  for (const outcome of outcomes) tallies[outcome.status] += 1
  return tallies
}

function incrementTallies(tallies: FleetFanoutTallies, status: FleetOutcomeStatus): void {
  tallies[status] += 1
}

function scrubConfiguredValues(text: string, roster: readonly RosterEntry[]): string {
  let out = text
  for (const entry of roster) {
    for (const secret of [entry.host, entry.binary]) {
      if (secret !== undefined && secret !== "") out = out.split(secret).join("[configured]")
    }
  }
  return out
}

export function normalizeFleetProbeVerdict(raw: unknown): FleetProbeVerdict {
  if (raw === true) return "online"
  if (raw === false) return "offline"
  if (typeof raw === "string") {
    const verdict = raw.trim().toLowerCase()
    if (verdict === "online" || verdict === "offline" || verdict === "unavailable") return verdict
    return "unavailable"
  }
  if (isRecord(raw)) {
    const probe = raw["probe"]
    if (probe === "online" || probe === "offline" || probe === "unavailable") return probe
    if (typeof raw["online"] === "boolean") return raw["online"] ? "online" : "offline"
    if (typeof raw["ok"] === "boolean") return raw["ok"] ? "online" : "offline"
    const status = raw["status"]
    if (status === "online" || status === "offline" || status === "unavailable") return status
  }
  return "unavailable"
}

export function normalizeFleetExecutorResult(raw: unknown): FleetExecutorResult {
  if (raw === true) return { ok: true, exitStatus: 0 }
  if (raw === false) return { ok: false, error: "executor_failed", code: "executor_failed" }
  if (!isRecord(raw)) return { ok: true, exitStatus: 0 }
  const errorRaw = raw["error"] ?? raw["reason"] ?? raw["message"]
  const error =
    errorRaw !== undefined && errorRaw !== null && errorRaw !== ""
      ? truncate(errorText(errorRaw), MAX_REASON_CHARS)
      : undefined
  const statusValue = raw["status"] ?? raw["exitStatus"]
  const exitStatus =
    typeof statusValue === "number" && Number.isFinite(statusValue)
      ? Math.floor(statusValue)
      : statusValue === null
        ? null
        : undefined
  const code = safeCode(raw["code"])
  const timedOut =
    raw["timedOut"] === true ||
    raw["timeout"] === true ||
    (code !== undefined && (code === "timeout" || code === "timed_out")) ||
    (error !== undefined && isTimeoutText(error))
  let ok: boolean
  if (typeof raw["ok"] === "boolean") ok = raw["ok"]
  else ok = error === undefined && (exitStatus === 0 || exitStatus === undefined)
  return {
    ok,
    ...(exitStatus !== undefined ? { exitStatus } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(timedOut ? { timedOut: true } : {}),
    stdout: truncate(decodeText(raw["stdout"] ?? raw["output"]), MAX_OUTPUT_CHARS),
    stderr: truncate(decodeText(raw["stderr"]), MAX_OUTPUT_CHARS),
  }
}

/**
 * Adapts a remote-exec service port to the per-target fleet executor port.
 * The remote-exec exec signature has no per-call timeout parameter, so
 * timeoutMs from the fleet input is not forwarded here: the underlying
 * port applies its own configured spawn timeout, and a timeout failure it
 * reports still classifies as rejected with reason "timeout" in fleet.
 */
export function createFleetExecutorFromRemoteExecPort(
  port: FleetRemoteExecPortLike | RemoteExecPort,
): FleetExecutorPort {
  return async (input) => {
    try {
      const result = await port.exec({ remote: input.remote, argv: [...input.argv] })
      return normalizeFleetExecutorResult(result)
    } catch (err) {
      return {
        ok: false,
        error: truncate(errorText(err), MAX_REASON_CHARS),
        code: "executor_failed",
        ...(isRecord(err) ? { code: safeCode(err["code"]) ?? "executor_failed" } : {}),
      }
    }
  }
}

export interface SpawnFleetExecutorOptions {
  sshBinary?: string
  hcBinary?: string
  timeoutMs?: number
}

/**
 * Adapts a raw spawn port (the remote-exec spawn shape) to the per-target
 * fleet executor port using the exported remote-exec argv builders. Binary
 * resolution is entry.binary, then the configured per-kind binary name.
 * Host values stay inside the spawned argv and never enter fleet results.
 */
export function createFleetExecutorFromSpawnPort(
  spawn: RemoteExecSpawnPort,
  remotes: readonly RemoteExecRemoteConfig[],
  options: SpawnFleetExecutorOptions = {},
): FleetExecutorPort {
  const parsed = parseRemoteExecConfig({ remotes })
  const entries = parsed.remotes ?? []
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  const names = entries.map((entry) => entry.name)
  return async (input) => {
    const entry = byName.get(input.remote)
    if (entry === undefined) {
      return {
        ok: false,
        code: "unknown_remote",
        error: `unknown remote "${input.remote}" (configured: ${names.length > 0 ? names.join(", ") : "none"})`,
      }
    }
    if (entry.kind !== "hc" && (entry.host === undefined || entry.host === "")) {
      return { ok: false, code: "missing_host", error: `remote "${entry.name}" has no host configured` }
    }
    const binary =
      entry.binary !== undefined && entry.binary !== ""
        ? entry.binary
        : entry.kind === "hc"
          ? (options.hcBinary ?? "hc")
          : (options.sshBinary ?? "ssh")
    let raw: unknown
    try {
      raw = await spawn(binary, buildRemoteArgv(entry, input.argv), {
        shell: false,
        timeoutMs: input.timeoutMs ?? options.timeoutMs,
      })
    } catch (err) {
      return { ok: false, error: truncate(errorText(err), MAX_REASON_CHARS), code: "executor_failed" }
    }
    return normalizeFleetExecutorResult(raw)
  }
}

function hasExec(value: unknown): value is FleetRemoteExecPortLike {
  return isRecord(value) && typeof value["exec"] === "function"
}

async function callServiceMethod(
  record: Record<string, unknown>,
  key: string,
): Promise<{ called: boolean; value: unknown }> {
  const fn = record[key]
  if (typeof fn !== "function") return { called: false, value: undefined }
  try {
    const raw: unknown = Reflect.apply(fn, record, [])
    return { called: true, value: await raw }
  } catch {
    return { called: true, value: undefined }
  }
}

function normalizeRosterEntries(raw: unknown): RosterEntry[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const entries: RosterEntry[] = []
  for (const item of raw) {
    let name: string | undefined
    let kind: FleetRemoteKind = "unknown"
    let host: string | undefined
    let binary: string | undefined
    if (typeof item === "string") {
      name = item.trim()
    } else if (isRecord(item)) {
      name = trimmedString(item["name"]) ?? trimmedString(item["remote"])
      const rawKind = item["kind"]
      if (rawKind === "ssh" || rawKind === "hc") kind = rawKind
      host = trimmedString(item["host"])
      binary = trimmedString(item["binary"])
    }
    if (name === undefined || !isSafeRemoteName(name) || seen.has(name)) continue
    seen.add(name)
    entries.push({
      name,
      kind,
      ...(host !== undefined ? { host } : {}),
      ...(binary !== undefined ? { binary } : {}),
    })
  }
  return entries
}

type ArgvParse =
  | { ok: true; argv: string[] }
  | { ok: false; code: string; error: string; hint: string }

function parseFanoutArgv(input: FleetFanoutInput): ArgvParse {
  const invalid = (error: string, hint: string): ArgvParse => ({ ok: false, code: "invalid_argv", error, hint })
  const shellRefused = (): ArgvParse => ({
    ok: false,
    code: "shell_string_refused",
    error: "fleet_fanout requires op argv as {argv: string[]}; shell strings are refused",
    hint: "Pass op as {argv: [\"echo\", \"hello\"]}, never a single command string.",
  })
  const opRaw = input.op !== undefined ? input.op : input.argv
  const argsRaw = input.args
  const tokens: unknown[] = []
  if (opRaw === undefined) {
    if (argsRaw === undefined) return invalid("op is required", "Pass op as {argv: [\"echo\", \"hello\"]}.")
    if (typeof argsRaw === "string") return shellRefused()
    if (!Array.isArray(argsRaw)) return invalid("args must be an array of strings", "Pass args as argv tokens.")
    tokens.push(...argsRaw)
  } else {
    if (typeof opRaw === "string") return shellRefused()
    if (Array.isArray(opRaw)) {
      tokens.push(...opRaw)
    } else if (isRecord(opRaw)) {
      const argvField = opRaw["argv"]
      if (typeof argvField === "string") return shellRefused()
      if (!Array.isArray(argvField)) return invalid("op.argv must be an array of strings", "Pass op as {argv: [\"echo\", \"hello\"]}.")
      tokens.push(...argvField)
    } else {
      return invalid("op must be {argv: string[]} or an argv array", "Pass op as {argv: [\"echo\", \"hello\"]}.")
    }
    if (argsRaw !== undefined) {
      if (typeof argsRaw === "string") return shellRefused()
      if (!Array.isArray(argsRaw)) return invalid("args must be an array of strings", "Pass args as extra argv tokens appended after op.argv.")
      tokens.push(...argsRaw)
    }
  }
  if (tokens.length === 0) return invalid("argv must be a non-empty array of strings", "Pass a non-empty argv array.")
  if (tokens.some((token) => typeof token !== "string")) {
    return invalid("every argv element must be a string", "Pass argv elements as strings only.")
  }
  const argv = tokens.filter((token): token is string => typeof token === "string")
  if (argv.some((token) => CONTROL_RE.test(token))) {
    return invalid("argv elements must not contain control characters", "Pass plain argv strings without control characters.")
  }
  if (argv.length === 1 && SHELL_SINGLE_RE.test(argv[0] ?? "")) return shellRefused()
  const argv0 = argv[0] ?? ""
  if (
    argv0 === "" ||
    /\s/.test(argv0) ||
    argv0.startsWith("-") ||
    argv0.startsWith("~") ||
    argv0 === "." ||
    argv0 === ".." ||
    argv0.startsWith("../")
  ) {
    return invalid(
      "argv[0] must be one executable token without whitespace, a leading dash or tilde, or a dot segment",
      "Pass argv[0] as a command name or an executable path.",
    )
  }
  return { ok: true, argv }
}

function isAborted(signal: unknown): boolean {
  try {
    if (signal === true) return true
    if ((typeof signal === "object" && signal !== null) || typeof signal === "function") {
      const value: unknown = Reflect.get(signal, "aborted")
      return value === true
    }
    return false
  } catch {
    return false
  }
}

export class LocalFleetPort implements FleetPort {
  private readonly deps: FleetPortDeps
  private readonly parsedConfig: RemoteExecConfig
  private readonly explicitRoster: RosterEntry[]
  private readonly defaultTimeoutMs: number
  private readonly serviceResolver: () => unknown
  private readonly cumulative = new Map<string, FleetFanoutTallies>()
  private lastPerRemote = new Map<string, FleetFanoutTallies>()
  private lastFanoutRecord: FleetLastFanout | null = null

  constructor(deps: FleetPortDeps = {}) {
    this.deps = deps
    this.parsedConfig = parseRemoteExecConfig(deps.config ?? {})
    const explicitSource = deps.remotes ?? deps.roster ?? this.parsedConfig.remotes ?? []
    const parsed = parseRemoteExecConfig({ remotes: explicitSource })
    this.explicitRoster = (parsed.remotes ?? []).map((entry) => ({
      name: entry.name,
      kind: entry.kind ?? "ssh",
      ...(entry.host !== undefined ? { host: entry.host } : {}),
      ...(entry.binary !== undefined ? { binary: entry.binary } : {}),
    }))
    this.defaultTimeoutMs =
      typeof deps.timeoutMs === "number" && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
        ? Math.floor(deps.timeoutMs)
        : this.parsedConfig.timeoutMs !== undefined && this.parsedConfig.timeoutMs > 0
          ? Math.floor(this.parsedConfig.timeoutMs)
          : DEFAULT_TIMEOUT_MS
    if (deps.serviceResolver !== undefined) {
      this.serviceResolver = deps.serviceResolver
    } else if (deps.services !== undefined) {
      const services = deps.services
      this.serviceResolver = () => services.get(REMOTE_EXEC_SERVICE_KEY)
    } else {
      this.serviceResolver = () => undefined
    }
  }

  private resolveService(): unknown {
    try {
      return this.serviceResolver()
    } catch {
      return undefined
    }
  }

  private async serviceRoster(service: unknown): Promise<RosterEntry[]> {
    if (!isRecord(service)) return []
    const methodKeys = ["listRemotesDetailed", "getRemotes", "roster", "listRemotes", "configuredRemoteNames"]
    for (const key of methodKeys) {
      const { called, value } = await callServiceMethod(service, key)
      if (!called) continue
      const entries = normalizeRosterEntries(value)
      if (entries.length > 0) return entries
    }
    for (const key of ["remotes", "configuredRemotes", "roster"]) {
      const entries = normalizeRosterEntries(service[key])
      if (entries.length > 0) return entries
    }
    return []
  }

  private async resolveRoster(service: unknown): Promise<RosterEntry[]> {
    if (this.explicitRoster.length > 0) return this.explicitRoster
    return this.serviceRoster(service)
  }

  private async resolveRuntime(): Promise<RuntimeContext> {
    const service = this.resolveService()
    const roster = await this.resolveRoster(service)
    const directExecutor =
      this.deps.executorPort ?? this.deps.executor ?? this.deps.runOnRemote
    const depRemoteExec = this.deps.remoteExecPort ?? this.deps.remoteExec
    const depSpawn = this.deps.spawnPort ?? this.deps.spawn ?? this.deps.runner
    let executor: FleetExecutorPort | undefined
    if (directExecutor !== undefined) {
      executor = directExecutor
    } else if (depRemoteExec !== undefined) {
      executor = createFleetExecutorFromRemoteExecPort(depRemoteExec)
    } else if (depSpawn !== undefined) {
      executor = createFleetExecutorFromSpawnPort(
        depSpawn,
        roster.map((entry) => ({
          name: entry.name,
          kind: entry.kind === "unknown" ? undefined : entry.kind,
          ...(entry.host !== undefined ? { host: entry.host } : {}),
          ...(entry.binary !== undefined ? { binary: entry.binary } : {}),
        })),
        {
          sshBinary: this.deps.sshBinary ?? this.parsedConfig.sshBinary,
          hcBinary: this.deps.hcBinary ?? this.parsedConfig.hcBinary,
          timeoutMs: this.defaultTimeoutMs,
        },
      )
    } else if (typeof service === "function") {
      executor = service as FleetExecutorPort
    } else if (hasExec(service)) {
      executor = createFleetExecutorFromRemoteExecPort(service)
    }
    const probePort = this.deps.probePort ?? this.deps.probe
    const remoteExecAvailable =
      executor !== undefined || depRemoteExec !== undefined || service !== undefined
    return {
      roster,
      ...(executor !== undefined ? { executor } : {}),
      ...(probePort !== undefined ? { probePort } : {}),
      service,
      remoteExecAvailable,
    }
  }

  private async probeRemote(
    runtime: RuntimeContext,
    remote: string,
    timeoutMs: number,
  ): Promise<FleetProbeVerdict> {
    if (runtime.probePort !== undefined) {
      try {
        const raw = await runtime.probePort({ remote, timeoutMs })
        return normalizeFleetProbeVerdict(raw)
      } catch {
        return "offline"
      }
    }
    if (runtime.executor === undefined) return "unavailable"
    try {
      const raw = await runtime.executor({ remote, argv: ["true"], timeoutMs })
      return normalizeFleetExecutorResult(raw).ok ? "online" : "offline"
    } catch {
      return "offline"
    }
  }

  async list(): Promise<FleetListResult> {
    try {
      const runtime = await this.resolveRuntime()
      const remotes: FleetRemoteListEntry[] = []
      for (const entry of runtime.roster) {
        const probe = await this.probeRemote(runtime, entry.name, this.defaultTimeoutMs)
        remotes.push({ name: entry.name, kind: entry.kind, probe })
      }
      return {
        remotes,
        configuredRemotes: runtime.roster.map((entry) => entry.name),
        remoteExecAvailable: runtime.remoteExecAvailable,
      }
    } catch {
      return { remotes: [], configuredRemotes: [], remoteExecAvailable: false }
    }
  }

  private refusal(
    runtime: RuntimeContext,
    code: string,
    error: string,
    hint: string,
  ): FleetFanoutResult {
    return {
      ok: false,
      cancelled: false,
      outcomes: [],
      tallies: zeroTallies(),
      total: 0,
      configuredRemotes: runtime.roster.map((entry) => entry.name),
      error,
      code,
      hint,
      kind: "usage",
    }
  }

  private recordOutcome(outcome: FleetFanoutOutcome, lastCounts: Map<string, FleetFanoutTallies>): void {
    if (outcome.remote !== "") {
      let cumulative = this.cumulative.get(outcome.remote)
      if (cumulative === undefined) {
        cumulative = zeroTallies()
        this.cumulative.set(outcome.remote, cumulative)
      }
      incrementTallies(cumulative, outcome.status)
      let last = lastCounts.get(outcome.remote)
      if (last === undefined) {
        last = zeroTallies()
        lastCounts.set(outcome.remote, last)
      }
      incrementTallies(last, outcome.status)
    }
  }

  async fanout(input: FleetFanoutInput): Promise<FleetFanoutResult> {
    const runtime = await this.resolveRuntime()
    const configuredNames = runtime.roster.map((entry) => entry.name)
    if (!Array.isArray(input?.targets)) {
      return this.refusal(
        runtime,
        "invalid_targets",
        "targets must be an array of configured remote names",
        "Pass targets as an array of remote NAME values from the configured roster.",
      )
    }
    let timeoutMs = this.defaultTimeoutMs
    if (input.timeoutMs !== undefined) {
      if (
        typeof input.timeoutMs !== "number" ||
        !Number.isFinite(input.timeoutMs) ||
        input.timeoutMs <= 0
      ) {
        return this.refusal(
          runtime,
          "invalid_timeout",
          "timeoutMs must be a positive number when given",
          "Pass timeoutMs as a positive per-target timeout in milliseconds, or omit it.",
        )
      }
      timeoutMs = Math.floor(input.timeoutMs)
    }
    const parsedArgv = parseFanoutArgv(input)
    if (!parsedArgv.ok) return this.refusal(runtime, parsedArgv.code, parsedArgv.error, parsedArgv.hint)
    const argv = parsedArgv.argv
    const rosterNames = new Set(configuredNames)
    const outcomes: FleetFanoutOutcome[] = []
    const seen = new Set<string>()
    const lastCounts = new Map<string, FleetFanoutTallies>()
    let cancelled = false
    const targets: unknown[] = input.targets
    for (let index = 0; index < targets.length; index++) {
      const rawTarget = targets[index]
      const label = typeof rawTarget === "string" ? rawTarget.trim() : ""
      if (isAborted(input.signal)) {
        cancelled = true
        for (let rest = index; rest < targets.length; rest++) {
          const restRaw = targets[rest]
          const restLabel = typeof restRaw === "string" ? restRaw.trim() : ""
          const outcome: FleetFanoutOutcome = {
            remote: restLabel,
            status: "skipped",
            reason: "cancelled",
          }
          outcomes.push(outcome)
          this.recordOutcome(outcome, lastCounts)
        }
        break
      }
      if (typeof rawTarget !== "string" || label === "") {
        const outcome: FleetFanoutOutcome = {
          remote: "",
          status: "rejected",
          reason: "invalid_target",
          code: "invalid_target",
        }
        outcomes.push(outcome)
        this.recordOutcome(outcome, lastCounts)
        continue
      }
      if (seen.has(label)) {
        const outcome: FleetFanoutOutcome = { remote: label, status: "skipped", reason: "duplicate" }
        outcomes.push(outcome)
        this.recordOutcome(outcome, lastCounts)
        continue
      }
      seen.add(label)
      if (!rosterNames.has(label)) {
        const outcome: FleetFanoutOutcome = {
          remote: label,
          status: "rejected",
          reason: scrubConfiguredValues(
            `unknown remote "${label}" (configured: ${configuredNames.length > 0 ? configuredNames.join(", ") : "none"})`,
            runtime.roster,
          ),
          code: "unknown_remote",
        }
        outcomes.push(outcome)
        this.recordOutcome(outcome, lastCounts)
        continue
      }
      const verdict = await this.probeRemote(runtime, label, timeoutMs)
      if (verdict === "offline") {
        const outcome: FleetFanoutOutcome = { remote: label, status: "skipped", reason: "offline" }
        outcomes.push(outcome)
        this.recordOutcome(outcome, lastCounts)
        continue
      }
      if (runtime.executor === undefined) {
        const outcome: FleetFanoutOutcome = {
          remote: label,
          status: "rejected",
          reason: "executor_unavailable",
          code: "executor_unavailable",
        }
        outcomes.push(outcome)
        this.recordOutcome(outcome, lastCounts)
        continue
      }
      let normalized: FleetExecutorResult
      try {
        const raw = await runtime.executor({ remote: label, argv: [...argv], timeoutMs })
        normalized = normalizeFleetExecutorResult(raw)
      } catch (err) {
        const text = truncate(scrubConfiguredValues(errorText(err), runtime.roster), MAX_REASON_CHARS)
        const code = isRecord(err) ? safeCode(err["code"]) : undefined
        const thrownTimedOut =
          isRecord(err) &&
          (err["timedOut"] === true || code === "timeout" || code === "timed_out")
        const outcome: FleetFanoutOutcome = thrownTimedOut || isTimeoutText(text)
          ? { remote: label, status: "rejected", reason: "timeout", code: "timeout" }
          : {
              remote: label,
              status: "rejected",
              reason: text !== "" ? text : "executor_failed",
              code: code ?? "executor_error",
            }
        outcomes.push(outcome)
        this.recordOutcome(outcome, lastCounts)
        continue
      }
      let outcome: FleetFanoutOutcome
      if (isTimeoutResult(normalized) && !normalized.ok) {
        outcome = {
          remote: label,
          status: "rejected",
          reason: "timeout",
          code: "timeout",
          ...(normalized.exitStatus !== undefined ? { exitStatus: normalized.exitStatus } : {}),
        }
      } else if (normalized.ok) {
        outcome = {
          remote: label,
          status: "fulfilled",
          ...(normalized.exitStatus !== undefined ? { exitStatus: normalized.exitStatus } : {}),
        }
      } else {
        const reasonText =
          normalized.error !== undefined
            ? scrubConfiguredValues(normalized.error, runtime.roster)
            : normalized.code !== undefined
              ? normalized.code
              : "executor_failed"
        outcome = {
          remote: label,
          status: "rejected",
          reason: reasonText,
          code: normalized.code ?? "executor_failed",
          ...(normalized.exitStatus !== undefined ? { exitStatus: normalized.exitStatus } : {}),
        }
      }
      outcomes.push(outcome)
      this.recordOutcome(outcome, lastCounts)
    }
    const tallies = talliesOf(outcomes)
    this.lastPerRemote = lastCounts
    this.lastFanoutRecord = { tallies: { ...tallies }, total: outcomes.length, cancelled }
    return {
      ok: !cancelled,
      cancelled,
      outcomes,
      tallies,
      total: outcomes.length,
      configuredRemotes: configuredNames,
    }
  }

  private async forwardCounts(
    runtime: RuntimeContext,
  ): Promise<Map<string, number | null> | null> {
    const names = runtime.roster.map((entry) => entry.name)
    const injected = this.deps.countForwards
    if (injected !== undefined) {
      const counts = new Map<string, number | null>()
      for (const name of names) {
        try {
          const value = await injected(name)
          counts.set(name, typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : null)
        } catch {
          counts.set(name, null)
        }
      }
      return counts
    }
    const injectedCounts = this.deps.forwardCounts
    if (injectedCounts !== undefined) {
      const counts = new Map<string, number | null>()
      for (const name of names) {
        try {
          const value =
            typeof injectedCounts === "function" ? await injectedCounts(name) : injectedCounts[name]
          counts.set(name, typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : null)
        } catch {
          counts.set(name, null)
        }
      }
      return counts
    }
    const hasRemoteExecContext =
      runtime.service !== undefined &&
      runtime.service !== null ||
      this.deps.remoteExecPort !== undefined ||
      this.deps.remoteExec !== undefined ||
      this.deps.executorPort !== undefined ||
      this.deps.executor !== undefined ||
      this.deps.spawnPort !== undefined ||
      this.deps.spawn !== undefined ||
      this.deps.runner !== undefined
    if (!hasRemoteExecContext) return null
    const countRecords = (records: readonly unknown[]): Map<string, number | null> => {
      const counts = new Map<string, number | null>(names.map((name) => [name, 0]))
      for (const record of records) {
        if (!isRecord(record)) continue
        const remote = trimmedString(record["remote"])
        if (remote !== undefined && counts.has(remote)) {
          counts.set(remote, (counts.get(remote) ?? 0) + 1)
        }
      }
      return counts
    }
    if (isRecord(runtime.service)) {
      for (const key of ["listForwards", "forwards"]) {
        const { called, value } = await callServiceMethod(runtime.service, key)
        if (called && Array.isArray(value)) return countRecords(value)
      }
      if (Array.isArray(runtime.service["forwards"])) {
        return countRecords(runtime.service["forwards"])
      }
    }
    const ledgerPath =
      this.deps.forwardsPath ??
      this.deps.ledgerPath ??
      (this.deps.dataDir !== undefined && this.deps.dataDir !== "" ? netForwardsPath(this.deps.dataDir) : undefined)
    if (ledgerPath !== undefined) {
      try {
        return countRecords(readNetForwards(ledgerPath).forwards)
      } catch {
        return null
      }
    }
    return null
  }

  async stats(): Promise<FleetStatsResult> {
    try {
      const runtime = await this.resolveRuntime()
      const counts = await this.forwardCounts(runtime)
      const remotes: FleetStatsRemote[] = []
      for (const entry of runtime.roster) {
        const probe = await this.probeRemote(runtime, entry.name, this.defaultTimeoutMs)
        const cumulative = this.cumulative.get(entry.name)
        const last = this.lastPerRemote.get(entry.name)
        remotes.push({
          name: entry.name,
          kind: entry.kind,
          probe,
          fanout: cumulative !== undefined ? { ...cumulative } : zeroTallies(),
          lastFanout: last !== undefined ? { ...last } : null,
          forwards: counts === null ? null : (counts.get(entry.name) ?? null),
        })
      }
      return {
        remotes,
        configuredRemotes: runtime.roster.map((entry) => entry.name),
        remoteExecAvailable: runtime.remoteExecAvailable,
        probeAvailable: runtime.probePort !== undefined || runtime.executor !== undefined,
        lastFanout:
          this.lastFanoutRecord !== null
            ? { ...this.lastFanoutRecord, tallies: { ...this.lastFanoutRecord.tallies } }
            : null,
        ephemeral: true,
      }
    } catch {
      return {
        remotes: [],
        configuredRemotes: [],
        remoteExecAvailable: false,
        probeAvailable: false,
        lastFanout: null,
        ephemeral: true,
      }
    }
  }
}

export function createFleetPort(deps: FleetPortDeps = {}): FleetPort {
  return new LocalFleetPort(deps)
}

export function createFleetFeature(deps: FleetFeatureDeps = {}): MicroFeature<RemoteExecConfig> {
  let port: FleetPort = createFleetPort(deps)

  const fleetList: V1ToolDefinition = {
    description:
      "List configured fleet remotes by NAME and kind from the remote-exec roster, with a per-remote probe verdict (online, offline, or unavailable). Host and binary values never appear in the result. Missing remote-exec service yields probe unavailable, never a throw.",
    args: {},
    async execute() {
      return port.list()
    },
  }

  const fleetFanout: V1ToolDefinition = {
    description:
      "Run one argv template on each target remote by NAME via the remote-exec-backed executor. op is {argv: string[]} (shell strings refused); args appends extra argv tokens. Outcomes classify per target as fulfilled, rejected, or skipped with reason offline, duplicate, or cancelled. A flipped signal stops dispatch with cancelled: true. Unknown targets reject naming the configured roster.",
    args: {
      targets: { type: "array" },
      op: { type: "object" },
      args: { type: "array" },
      timeoutMs: { type: "number" },
    },
    async execute(args) {
      return port.fanout({
        targets: args["targets"],
        op: args["op"],
        argv: args["argv"],
        args: args["args"],
        timeoutMs: args["timeoutMs"],
        signal: args["signal"],
      })
    },
  }

  const fleetStats: V1ToolDefinition = {
    description:
      "Report per-remote fleet probe verdicts, ephemeral in-memory fanout tallies (cumulative and last fanout), and port-forward counts from the remote-exec ledger when available. Names and kinds only; counters are lost on reload.",
    args: {},
    async execute() {
      return port.stats()
    },
  }

  return defineFeature<RemoteExecConfig>({
    name: "fleet",
    apiVersion: 1,
    provides: [FLEET_SERVICE_KEY],
    requires: [REMOTE_EXEC_SERVICE_KEY],
    configSchema: { parse: parseRemoteExecConfig },
    claims: { tools: [...FLEET_TOOLS] },
    init(ctx: FeatureContext<RemoteExecConfig>) {
      const services = ctx?.services
      port = createFleetPort({
        ...deps,
        config: deps.config ?? ctx?.config ?? {},
        forwardsPath:
          deps.forwardsPath ??
          deps.ledgerPath ??
          (deps.dataDir !== undefined && deps.dataDir !== ""
            ? netForwardsPath(deps.dataDir)
            : ctx?.paths?.dataDir
              ? netForwardsPath(ctx.paths.dataDir)
              : undefined),
        serviceResolver:
          deps.serviceResolver ??
          (() => {
            try {
              return services?.get(REMOTE_EXEC_SERVICE_KEY)
            } catch {
              return undefined
            }
          }),
      })
      try {
        services?.set(FLEET_SERVICE_KEY, port)
      } catch {
        // Soft registration only: a read-only services map must not fail init.
      }
      return { tools: { fleet_list: fleetList, fleet_fanout: fleetFanout, fleet_stats: fleetStats } }
    },
  })
}
