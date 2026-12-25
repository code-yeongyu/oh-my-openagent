import { randomUUID } from "node:crypto"
import { readdirSync, readFileSync, statSync, statfsSync } from "node:fs"
import { cpus } from "node:os"
import { join } from "node:path"
import { atomicWriteJson, readJsonSafe } from "../kernel/dori-helpers.ts"
import { canonicalAgentDir, resolvePortDataDir } from "../kernel/paths.ts"
import { isValidLaneKey, listLanes, readCheckpoints, readReports } from "../features/dori-lane-store.ts"
import {
  DOCTOR_BINARY_NAMES,
  computeDefaultDoctorDeps,
  probeDoctorBinaries,
  type DoctorBinaryName,
  type DoctorBinaryProbeResult,
  type DoctorVersionFn,
  type DoctorWhichFn,
} from "../features/lifecycle.ts"

// Wave 6 CLI extensions (DORI-COMPAT-PLAN sections 2.4 heavy-slots,
// build-gate, host-update/service, crash-report, program-resume rows,
// 2.5 CLI extensions row, 3.7 Wave 6 CLI, 7 W6 exit). Mirrors the
// mesh.ts and migrate.ts handler style: argv parsing into flags, a
// {code, lines} result (the CliResult shape from src/cli/main.ts),
// injected deps, and honest refusals when state or ports are absent.
// This handler is async because the injected host runner may answer
// asynchronously; the integrator branch in src/cli/main.ts must await
// it, exactly like the migrate branch. Nothing is written to stdout.
//
// argv shape: the first token is the top-level group (heavy, build,
// agents, host, crash, resume). A leading literal "dori" or
// "omo-port" token is also stripped, so the integrator may pass
// [command, ...rest] straight through.
//
// Secret hygiene: the build handoff --url value is discarded at the
// parse boundary and only the "presigned:withheld" marker is stored
// or printed. Crash and resume status never dump file contents
// beyond an allowlist. No binaries are shipped, downloaded, or
// spawned by default: host actions run only through an injected
// runner (deps.hostRunner), and without one they print a plan.

/** Structural CliResult shape (code + lines), identical to src/cli/main.ts CliResult. */
export interface DoriExtCliResult {
  code: number
  lines: string[]
}

/**
 * Lane env var for the build gate. Documented equivalent of the
 * upstream DORI_LANE caller check: the value must be a valid lane key
 * (see isValidLaneKey in features/dori-lane-store.ts).
 */
export const BUILD_LANE_ENV = "OMO_DORI_LANE" as const

/** Stored and printed in place of any presigned URL value. Never the URL itself. */
export const BUILD_URL_REF_WITHHELD = "presigned:withheld" as const

export const HEAVY_DEFAULT_LOAD_FACTOR = 2
/** Default load admission factor: refuse when loadavg1m exceeds cpuCount times this. */
export const HEAVY_LOAD_FACTOR = HEAVY_DEFAULT_LOAD_FACTOR
/** Minimum available-memory ratio for heavy admission. */
export const HEAVY_MIN_MEM_AVAILABLE_RATIO = 0.15
/** Alias of HEAVY_MIN_MEM_AVAILABLE_RATIO. */
export const HEAVY_MEM_AVAILABLE_MIN_RATIO = HEAVY_MIN_MEM_AVAILABLE_RATIO

export interface HeavyProbes {
  loadavg1m?: number
  cpuCount?: number
  memAvailableRatio?: number
  diskFreeBytes?: number
}

export interface HeavyAdmissionOptions {
  loadFactor?: number
  minMemAvailableRatio?: number
}

export interface HeavyAdmission {
  admitted: boolean
  breaches: string[]
  loadLimit?: number
  summary: string
}

export interface HeavyQueueEntry {
  id: string
  label: string
  startedAt: number
  finishedAt?: number
}

export interface BuildReceipt {
  lane: string
  verdict: "pass" | "handoff"
  urlRef?: string
  /** Epoch ms on write; a stored ISO string is tolerated on read. */
  at: number | string
}

export const HOST_BINARIES = DOCTOR_BINARY_NAMES
export type HostBinaryName = DoctorBinaryName

/**
 * Documented upstream-app argv shape (assumption, adjustable here):
 * each binary is invoked as `<binary> <action verb>` through the
 * injected runner, argv arrays only, and the upstream installer for
 * that binary stays the process of record. omo-port never downloads
 * an installer itself.
 */
export const HOST_ACTION_VERBS = {
  install: "install",
  uninstall: "uninstall",
  update: "update",
} as const
export type HostAction = keyof typeof HOST_ACTION_VERBS

export const HOST_SERVICE_UNIT = "omo-port" as const
export const HOST_SERVICE_COMMAND = "systemctl" as const
export const HOST_SERVICE_STATUS_ARGS_PREFIX = ["--user", "is-active"] as const
export const HOST_SERVICE_STATUS_ARGS: readonly string[] = [...HOST_SERVICE_STATUS_ARGS_PREFIX, HOST_SERVICE_UNIT]

export const DORI_EXT_COMMANDS = ["heavy", "build", "agents", "host", "crash", "resume"] as const
export type DoriExtCommand = (typeof DORI_EXT_COMMANDS)[number]

export const DORI_EXT_USAGE: readonly string[] = [
  "usage: omo-port heavy status|start|finish [--label <label>] [--id <id>]",
  "usage: omo-port build pass|handoff|status [--url <value>] [--lane <key>]",
  "usage: omo-port agents status",
  "usage: omo-port host verify|update|install|uninstall [binary] | host service status",
  "usage: omo-port crash status",
  "usage: omo-port resume status",
]

const USAGE_EXIT = 64

/** spawnSync-shaped host runner result: exit status plus captured output (or an error). */
export interface HostRunResult {
  status?: number | null
  stdout?: string | Buffer | null
  stderr?: string | Buffer | null
  error?: Error | string | null
}

/** argv runner for upstream host actions and the service probe. Never a shell string. */
export type HostRunner = (command: string, args: readonly string[]) => HostRunResult | Promise<HostRunResult>

export type DoriExtNow = (() => number) | number

export interface DoriExtDeps {
  isTTY?: boolean
  stdinIsTTY?: boolean
  /** Explicit kernel dataDir; defaults below resolve from agentDir or canonicalAgentDir. */
  dataDir?: string
  agentDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  /** Injected clock: a function or a fixed epoch-ms number. Defaults to Date.now. */
  now?: DoriExtNow
  /** Heavy admission probes, field by field. Absent fields are labelled unknown. */
  probes?: HeavyProbes
  heavyProbes?: HeavyProbes
  loadFactor?: number
  minMemAvailableRatio?: number
  heavyQueuePath?: string
  crashDir?: string
  resumeDir?: string
  /** Injected lifecycle-style binary probes for host verify. */
  which?: DoctorWhichFn
  binaryVersion?: DoctorVersionFn
  hostWhich?: DoctorWhichFn
  hostVersion?: DoctorVersionFn
  hostProbes?: readonly DoctorBinaryProbeResult[] | (() => readonly DoctorBinaryProbeResult[])
  /** Injected runner for host install/uninstall/service probes. No default spawns. */
  hostRunner?: HostRunner
  runner?: HostRunner
  commandRunner?: HostRunner
  serviceUnit?: string
  nextId?: () => string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function oneLine(value: unknown, maxLength: number): string {
  const text = typeof value === "string" ? value : value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : ""
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength)
}

function errorText(err: unknown): string {
  if (err instanceof Error) return oneLine(err.message, 200)
  if (typeof err === "string") return oneLine(err, 200)
  return oneLine(String(err), 200)
}

function resolveEnv(deps: DoriExtDeps): NodeJS.ProcessEnv {
  return deps.env ?? process.env
}

// Explicit homeDir wins over env: strip HOME and the agent dir trio so
// the canonicalAgentDir home parameter decides.
function agentDirFromHome(env: NodeJS.ProcessEnv, homeDir: string): string {
  return canonicalAgentDir(
    {
      ...env,
      HOME: undefined,
      OMO_CODING_AGENT_DIR: undefined,
      SENPI_CODING_AGENT_DIR: undefined,
      PI_CODING_AGENT_DIR: undefined,
    },
    homeDir,
  )
}

function resolveDataDir(deps: DoriExtDeps): string {
  if (typeof deps.dataDir === "string" && deps.dataDir.trim() !== "") return deps.dataDir
  const env = resolveEnv(deps)
  const agentDir = typeof deps.agentDir === "string" && deps.agentDir.trim() !== "" ? deps.agentDir : undefined
  const homeDir = typeof deps.homeDir === "string" && deps.homeDir.trim() !== "" ? deps.homeDir : undefined
  // An explicit agentDir with neither env nor home threaded keeps its
  // hermetic join(agentDir, "opencode-port") seam; threaded callers derive
  // through resolvePortDataDir (trio env keeps that join, unset trio uses
  // the XDG data root).
  if (agentDir !== undefined && deps.env === undefined && homeDir === undefined) {
    return join(agentDir, "opencode-port")
  }
  const derivedAgentDir = agentDir ?? (homeDir !== undefined ? agentDirFromHome(env, homeDir) : undefined)
  return resolvePortDataDir({ env, home: homeDir, agentDir: derivedAgentDir })
}

function resolveNowMs(deps: DoriExtDeps): number {
  const raw = typeof deps.now === "function" ? deps.now() : deps.now
  const value = finiteNumber(raw)
  return value !== undefined && value >= 0 ? value : Date.now()
}

function resolveIsTTY(deps: DoriExtDeps): boolean {
  return deps.isTTY ?? deps.stdinIsTTY ?? false
}

function resolveLoadFactor(deps: DoriExtDeps): number {
  const value = finiteNumber(deps.loadFactor)
  return value !== undefined && value > 0 ? value : HEAVY_LOAD_FACTOR
}

function resolveMinMemRatio(deps: DoriExtDeps): number {
  const value = finiteNumber(deps.minMemAvailableRatio)
  return value !== undefined && value >= 0 && value <= 1 ? value : HEAVY_MIN_MEM_AVAILABLE_RATIO
}

interface ParsedDoriArgs {
  positional: string[]
  flags: Map<string, string>
  /** True when a --url flag carried a value. The value itself is never retained. */
  hasUrl: boolean
}

const VALUE_FLAGS = new Set(["label", "id", "lane", "binary", "host", "to", "from"])

function parseDoriArgs(args: readonly string[]): ParsedDoriArgs {
  const flags = new Map<string, string>()
  const positional: string[] = []
  let hasUrl = false
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ""
    if (!token.startsWith("--") || token === "--") {
      if (token !== "--") positional.push(token)
      continue
    }
    const body = token.slice(2)
    const eq = body.indexOf("=")
    const name = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase()
    if (name === "url") {
      // The presigned URL value is discarded here, at the parse boundary.
      // Only the presence fact survives, so no error path can echo it.
      if (eq >= 0) {
        hasUrl = body.slice(eq + 1) !== ""
      } else {
        const next = args[index + 1]
        hasUrl = next !== undefined && next !== "" && !next.startsWith("--")
        if (hasUrl) index += 1
      }
      continue
    }
    let value = eq >= 0 ? body.slice(eq + 1) : undefined
    if (value === undefined && VALUE_FLAGS.has(name)) {
      const next = args[index + 1]
      if (next !== undefined && !next.startsWith("--")) {
        value = next
        index += 1
      }
    }
    if (value !== undefined && value !== "") flags.set(name, value)
  }
  return { positional, flags, hasUrl }
}

function flagValue(flags: ReadonlyMap<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = flags.get(name)
    if (value !== undefined && value !== "") return value
  }
  return undefined
}

function usageResult(lines: string[]): DoriExtCliResult {
  return { code: USAGE_EXIT, lines }
}

function unknownSubcommand(group: string, sub: string | undefined): DoriExtCliResult {
  const subject = sub !== undefined && sub !== "" ? `unknown ${group} subcommand: ${sub}` : `${group} subcommand required`
  return usageResult([subject, ...DORI_EXT_USAGE])
}

// ---------------------------------------------------------------------------
// Heavy queue: admission probes, queue file, start/finish/status
// ---------------------------------------------------------------------------

function validProbeValue(value: number | undefined, allowZero: boolean): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  if (allowZero ? value < 0 : value <= 0) return undefined
  return value
}

function normalizeProbes(raw: HeavyProbes): HeavyProbes {
  const loadavg1m = validProbeValue(finiteNumber(raw.loadavg1m), true)
  const cpuCountRaw = finiteNumber(raw.cpuCount)
  const cpuCount = cpuCountRaw !== undefined && cpuCountRaw > 0 ? Math.trunc(cpuCountRaw) : undefined
  const memAvailableRatio = validProbeValue(finiteNumber(raw.memAvailableRatio), true)
  const diskFreeBytes = validProbeValue(finiteNumber(raw.diskFreeBytes), true)
  return {
    ...(loadavg1m !== undefined ? { loadavg1m } : {}),
    ...(cpuCount !== undefined ? { cpuCount } : {}),
    ...(memAvailableRatio !== undefined ? { memAvailableRatio } : {}),
    ...(diskFreeBytes !== undefined ? { diskFreeBytes: Math.trunc(diskFreeBytes) } : {}),
  }
}

function formatMetric(value: number | undefined, digits: number): string {
  return value === undefined ? "unknown" : value.toFixed(digits)
}

/** One-line probe summary. Absent probes are labelled unknown, never guessed. */
export function heavyProbeSummary(probes: HeavyProbes): string {
  const normalized = normalizeProbes(probes)
  const diskFreeBytes =
    normalized.diskFreeBytes === undefined ? "unknown" : String(Math.trunc(normalized.diskFreeBytes))
  return [
    `loadavg1m=${formatMetric(normalized.loadavg1m, 2)}`,
    `cpuCount=${normalized.cpuCount === undefined ? "unknown" : String(normalized.cpuCount)}`,
    `memAvailableRatio=${formatMetric(normalized.memAvailableRatio, 3)}`,
    `diskFreeBytes=${diskFreeBytes}`,
  ].join(" ")
}

/**
 * Pure admission predicate. Refuses only on a known breached probe:
 * loadavg1m strictly above cpuCount times the load factor, or
 * memAvailableRatio strictly below the minimum ratio. Unknown probes
 * never block admission; they are labelled unknown in the summary.
 */
export function evaluateHeavyAdmission(probes: HeavyProbes, options: HeavyAdmissionOptions = {}): HeavyAdmission {
  const normalized = normalizeProbes(probes)
  const loadFactor =
    options.loadFactor !== undefined && Number.isFinite(options.loadFactor) && options.loadFactor > 0
      ? options.loadFactor
      : HEAVY_LOAD_FACTOR
  const minMemAvailableRatio =
    options.minMemAvailableRatio !== undefined &&
    Number.isFinite(options.minMemAvailableRatio) &&
    options.minMemAvailableRatio >= 0 &&
    options.minMemAvailableRatio <= 1
      ? options.minMemAvailableRatio
      : HEAVY_MIN_MEM_AVAILABLE_RATIO
  const breaches: string[] = []
  let loadLimit: number | undefined
  if (normalized.loadavg1m !== undefined && normalized.cpuCount !== undefined) {
    loadLimit = normalized.cpuCount * loadFactor
    if (normalized.loadavg1m > loadLimit) {
      breaches.push(`loadavg1m ${normalized.loadavg1m.toFixed(2)} exceeds cpuCount*${loadFactor} (${loadLimit.toFixed(2)})`)
    }
  }
  if (normalized.memAvailableRatio !== undefined && normalized.memAvailableRatio < minMemAvailableRatio) {
    breaches.push(`memAvailableRatio ${normalized.memAvailableRatio.toFixed(3)} below minimum ${minMemAvailableRatio}`)
  }
  return {
    admitted: breaches.length === 0,
    breaches,
    ...(loadLimit !== undefined ? { loadLimit } : {}),
    summary: heavyProbeSummary(normalized),
  }
}

function defaultHeavyProbes(dataDir: string): HeavyProbes {
  let loadavg1m: number | undefined
  try {
    const first = readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/)[0]
    const parsed = first !== undefined ? Number.parseFloat(first) : Number.NaN
    loadavg1m = Number.isFinite(parsed) ? parsed : undefined
  } catch {
    loadavg1m = undefined
  }
  let cpuCount: number | undefined
  try {
    const count = cpus().length
    cpuCount = count > 0 ? count : undefined
  } catch {
    cpuCount = undefined
  }
  let memAvailableRatio: number | undefined
  try {
    const text = readFileSync("/proc/meminfo", "utf8")
    let total: number | undefined
    let available: number | undefined
    for (const line of text.split(/\r?\n/)) {
      const match = /^(MemTotal|MemAvailable):\s+(\d+)\s+kB/.exec(line)
      if (match?.[1] === "MemTotal") total = Number(match[2])
      if (match?.[1] === "MemAvailable") available = Number(match[2])
    }
    memAvailableRatio =
      total !== undefined && available !== undefined && total > 0 ? available / total : undefined
  } catch {
    memAvailableRatio = undefined
  }
  let diskFreeBytes: number | undefined
  try {
    const stats = statfsSync(dataDir)
    diskFreeBytes = stats.bsize * stats.bfree
  } catch {
    try {
      const stats = statfsSync("/")
      diskFreeBytes = stats.bsize * stats.bfree
    } catch {
      diskFreeBytes = undefined
    }
  }
  return normalizeProbes({
    ...(loadavg1m !== undefined ? { loadavg1m } : {}),
    ...(cpuCount !== undefined ? { cpuCount } : {}),
    ...(memAvailableRatio !== undefined ? { memAvailableRatio } : {}),
    ...(diskFreeBytes !== undefined ? { diskFreeBytes } : {}),
  })
}

function resolveHeavyProbes(deps: DoriExtDeps, dataDir: string): HeavyProbes {
  const injected = deps.probes ?? deps.heavyProbes
  if (injected !== undefined) return normalizeProbes(injected)
  return defaultHeavyProbes(dataDir)
}

function heavyQueuePathFor(deps: DoriExtDeps, dataDir: string): string {
  if (typeof deps.heavyQueuePath === "string" && deps.heavyQueuePath.trim() !== "") return deps.heavyQueuePath
  return join(dataDir, "dori", "heavy", "queue.json")
}

function parseQueueEntry(raw: unknown): HeavyQueueEntry | undefined {
  if (!isRecord(raw)) return undefined
  const id = typeof raw["id"] === "string" && raw["id"] !== "" ? raw["id"] : undefined
  const label = typeof raw["label"] === "string" && raw["label"] !== "" ? raw["label"] : undefined
  const startedAt = finiteNumber(raw["startedAt"])
  if (id === undefined || label === undefined || startedAt === undefined) return undefined
  const finishedAt = finiteNumber(raw["finishedAt"])
  return {
    id,
    label,
    startedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  }
}

function readHeavyQueue(path: string): HeavyQueueEntry[] {
  const raw = readJsonSafe<unknown>(path)
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw["entries"])
      ? (raw["entries"] as unknown[])
      : []
  const entries: HeavyQueueEntry[] = []
  for (const item of list) {
    const entry = parseQueueEntry(item)
    if (entry !== undefined) entries.push(entry)
  }
  return entries
}

function sanitizeLabel(value: string | undefined): string {
  const text = oneLine(value ?? "", 120)
  return text === "" ? "heavy" : text
}

function runHeavyStatus(deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  const probes = resolveHeavyProbes(deps, dataDir)
  const entries = readHeavyQueue(heavyQueuePathFor(deps, dataDir))
  const active = entries.filter((entry) => entry.finishedAt === undefined)
  return {
    code: 0,
    lines: [
      `heavy status: ${active.length} active`,
      ...active.map((entry) => `heavy active: ${entry.id} label: ${entry.label} startedAt: ${entry.startedAt}`),
      `heavy probes: ${heavyProbeSummary(probes)}`,
    ],
  }
}

function runHeavyStart(args: readonly string[], deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  const parsed = parseDoriArgs(args)
  const label = sanitizeLabel(flagValue(parsed.flags, "label") ?? (parsed.positional.length > 0 ? parsed.positional.join(" ") : undefined))
  const probes = resolveHeavyProbes(deps, dataDir)
  const admission = evaluateHeavyAdmission(probes, {
    loadFactor: resolveLoadFactor(deps),
    minMemAvailableRatio: resolveMinMemRatio(deps),
  })
  if (!admission.admitted) {
    return {
      code: 1,
      lines: [
        `heavy start: refused; ${admission.breaches.join("; ")}`,
        `heavy probes: ${admission.summary}`,
      ],
    }
  }
  const id = deps.nextId !== undefined ? oneLine(deps.nextId(), 128) || randomUUID() : randomUUID()
  const entry: HeavyQueueEntry = { id, label, startedAt: resolveNowMs(deps) }
  const path = heavyQueuePathFor(deps, dataDir)
  atomicWriteJson(path, [...readHeavyQueue(path), entry])
  return {
    code: 0,
    lines: [`heavy start: admitted ${id} label: ${label}`, `heavy probes: ${admission.summary}`],
  }
}

function runHeavyFinish(args: readonly string[], deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  const parsed = parseDoriArgs(args)
  const id = flagValue(parsed.flags, "id") ?? parsed.positional[0]
  if (id === undefined || id.trim() === "") {
    return usageResult(["heavy finish: --id <id> is required", ...DORI_EXT_USAGE])
  }
  const path = heavyQueuePathFor(deps, dataDir)
  const entries = readHeavyQueue(path)
  const index = entries.findIndex((entry) => entry.id === id)
  const existing = entries[index]
  if (existing === undefined) {
    return { code: 1, lines: [`heavy finish: refused; entry not found: ${id}`] }
  }
  if (existing.finishedAt !== undefined) {
    return { code: 1, lines: [`heavy finish: refused; entry already finished: ${id}`] }
  }
  const finished: HeavyQueueEntry = { ...existing, finishedAt: resolveNowMs(deps) }
  entries[index] = finished
  atomicWriteJson(path, entries)
  return { code: 0, lines: [`heavy finish: finished ${id} label: ${finished.label}`] }
}

function runHeavy(args: readonly string[], deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  const sub = args[0]
  if (sub === "status") return runHeavyStatus(deps, dataDir)
  if (sub === "start") return runHeavyStart(args.slice(1), deps, dataDir)
  if (sub === "finish") return runHeavyFinish(args.slice(1), deps, dataDir)
  return unknownSubcommand("heavy", sub)
}

// ---------------------------------------------------------------------------
// Build gate: pass/handoff receipts, status read path
// ---------------------------------------------------------------------------

function buildReceiptPath(dataDir: string, lane: string): string {
  return join(dataDir, "dori", "build", `${lane}.json`)
}

function buildLaneRefusal(verb: string): DoriExtCliResult {
  return {
    code: 1,
    lines: [
      `build ${verb}: refused; ${BUILD_LANE_ENV} environment variable must be set to a valid lane key (equivalent of upstream DORI_LANE)`,
    ],
  }
}

function parseBuildReceipt(raw: unknown): BuildReceipt | undefined {
  if (!isRecord(raw)) return undefined
  const lane = typeof raw["lane"] === "string" && raw["lane"] !== "" ? raw["lane"] : undefined
  const verdict = raw["verdict"]
  if (lane === undefined || (verdict !== "pass" && verdict !== "handoff")) return undefined
  const atRaw = raw["at"]
  const at = typeof atRaw === "number" && Number.isFinite(atRaw) ? atRaw : typeof atRaw === "string" && atRaw !== "" ? atRaw : undefined
  if (at === undefined) return undefined
  const urlRef = typeof raw["urlRef"] === "string" && raw["urlRef"] !== "" ? BUILD_URL_REF_WITHHELD : undefined
  return { lane, verdict, ...(urlRef !== undefined ? { urlRef } : {}), at }
}

function runBuildWrite(verb: "pass" | "handoff", args: readonly string[], deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  const parsed = parseDoriArgs(args)
  const env = resolveEnv(deps)
  const laneRaw = env[BUILD_LANE_ENV]
  if (laneRaw === undefined || laneRaw.trim() === "") return buildLaneRefusal(verb)
  const lane = laneRaw.trim()
  if (!isValidLaneKey(lane)) return buildLaneRefusal(verb)
  const receipt: BuildReceipt = {
    lane,
    verdict: verb,
    ...(verb === "handoff" && parsed.hasUrl ? { urlRef: BUILD_URL_REF_WITHHELD } : {}),
    at: resolveNowMs(deps),
  }
  const path = buildReceiptPath(dataDir, lane)
  atomicWriteJson(path, receipt)
  return {
    code: 0,
    lines: [
      `build ${verb}: recorded lane: ${lane}`,
      `build receipt: ${path}`,
      ...(verb === "handoff" && parsed.hasUrl ? [`build urlRef: ${BUILD_URL_REF_WITHHELD}`] : []),
    ],
  }
}

function runBuildStatus(args: readonly string[], deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  const parsed = parseDoriArgs(args)
  const env = resolveEnv(deps)
  const laneFlag = flagValue(parsed.flags, "lane")
  const laneRaw = laneFlag ?? env[BUILD_LANE_ENV]
  if (laneRaw === undefined || laneRaw.trim() === "") {
    return { code: 0, lines: [`build status: no build receipt (no lane selected; set ${BUILD_LANE_ENV})`] }
  }
  const lane = laneRaw.trim()
  if (!isValidLaneKey(lane)) {
    return {
      code: 1,
      lines: [`build status: refused; ${BUILD_LANE_ENV} must be set to a valid lane key (equivalent of upstream DORI_LANE)`],
    }
  }
  const receipt = parseBuildReceipt(readJsonSafe<unknown>(buildReceiptPath(dataDir, lane)))
  if (receipt === undefined || receipt.lane !== lane) {
    return { code: 0, lines: [`build status: no build receipt for lane: ${lane}`] }
  }
  return {
    code: 0,
    lines: [
      `build status: ${receipt.verdict} lane: ${receipt.lane} at: ${receipt.at}`,
      ...(receipt.urlRef !== undefined ? [`build status urlRef: ${BUILD_URL_REF_WITHHELD}`] : []),
    ],
  }
}

function runBuild(args: readonly string[], deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  const sub = args[0]
  if (sub === "pass") return runBuildWrite("pass", args.slice(1), deps, dataDir)
  if (sub === "handoff") return runBuildWrite("handoff", args.slice(1), deps, dataDir)
  if (sub === "status") return runBuildStatus(args.slice(1), deps, dataDir)
  return unknownSubcommand("build", sub)
}

// ---------------------------------------------------------------------------
// Agents status: waiting lanes, last-report age, checkpoint counts
// ---------------------------------------------------------------------------

function countSafe(read: () => readonly unknown[]): number {
  try {
    return read().length
  } catch {
    return 0
  }
}

function runAgentsStatus(deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  const storeRoot = join(dataDir, "dori")
  let result: ReturnType<typeof listLanes>
  try {
    result = listLanes(storeRoot)
  } catch {
    return { code: 0, lines: ["agents status: no lanes found"] }
  }
  const { lanes, corruptCount } = result
  if (lanes.length === 0) {
    return {
      code: 0,
      lines: [
        "agents status: no lanes found",
        ...(corruptCount > 0 ? [`agents status: ${corruptCount} corrupt lane record(s) skipped`] : []),
      ],
    }
  }
  const now = resolveNowMs(deps)
  const waiting = lanes.filter((lane) => lane.status === "waiting")
  const lines: string[] = [`agents status: ${waiting.length} waiting of ${lanes.length} lane(s)`]
  for (const lane of waiting) {
    const lastReportAt = lane.lastReportAt
    const age = lastReportAt !== undefined ? `${Math.max(0, now - lastReportAt)}ms` : "unknown"
    const checkpoints = countSafe(() => readCheckpoints(storeRoot, lane.key))
    const reports = countSafe(() => readReports(storeRoot, lane.key))
    lines.push(
      `agent ${lane.key}: waiting lastReportAt: ${lastReportAt === undefined ? "unknown" : String(lastReportAt)} age: ${age} checkpoints: ${checkpoints} reports: ${reports}`,
    )
  }
  if (waiting.length === 0) lines.push("agents status: no lanes waiting")
  if (corruptCount > 0) lines.push(`agents status: ${corruptCount} corrupt lane record(s) skipped`)
  return { code: 0, lines }
}

function runAgents(args: readonly string[], deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  if (args[0] === "status") return runAgentsStatus(deps, dataDir)
  return unknownSubcommand("agents", args[0])
}

// ---------------------------------------------------------------------------
// Host: verify, print-only update, TTY-gated install/uninstall, service
// ---------------------------------------------------------------------------

function sanitizeProbeField(value: unknown, maxLength: number): string | undefined {
  const text = oneLine(typeof value === "string" ? value : "", maxLength)
  return text === "" ? undefined : text
}

function normalizeHostProbeList(raw: unknown): DoctorBinaryProbeResult[] {
  const byName = new Map<string, DoctorBinaryProbeResult>()
  const addRecord = (name: string, record: unknown): void => {
    if (typeof record === "boolean") {
      byName.set(name, { name: name as DoctorBinaryName, present: record })
      return
    }
    if (typeof record === "string") {
      const version = sanitizeProbeField(record, 80)
      byName.set(name, { name: name as DoctorBinaryName, present: version !== undefined, ...(version !== undefined ? { version } : {}) })
      return
    }
    if (!isRecord(record)) return
    const path = sanitizeProbeField(record["path"], 200)
    const version = sanitizeProbeField(record["version"], 80)
    const present =
      typeof record["present"] === "boolean"
        ? record["present"]
        : typeof record["found"] === "boolean"
          ? record["found"]
          : path !== undefined || version !== undefined
    byName.set(name, {
      name: name as DoctorBinaryName,
      present,
      ...(path !== undefined ? { path } : {}),
      ...(version !== undefined ? { version } : {}),
    })
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isRecord(item) && typeof item["name"] === "string") addRecord(item["name"], item)
    }
  } else if (isRecord(raw)) {
    for (const [name, record] of Object.entries(raw)) addRecord(name, record)
  }
  return DOCTOR_BINARY_NAMES.map((name) => byName.get(name) ?? { name, present: false })
}

function resolveHostProbeResults(deps: DoriExtDeps): DoctorBinaryProbeResult[] {
  if (deps.hostProbes !== undefined) {
    try {
      const raw: unknown = typeof deps.hostProbes === "function" ? deps.hostProbes() : deps.hostProbes
      return normalizeHostProbeList(raw)
    } catch {
      return DOCTOR_BINARY_NAMES.map((name) => ({ name, present: false }))
    }
  }
  const injectedWhich = deps.hostWhich ?? deps.which
  const injectedVersion = deps.hostVersion ?? deps.binaryVersion
  if (typeof injectedWhich === "function") {
    return probeDoctorBinaries(injectedWhich, typeof injectedVersion === "function" ? injectedVersion : undefined)
  }
  const defaults = computeDefaultDoctorDeps({
    env: resolveEnv(deps),
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
  })
  if (typeof defaults.which !== "function") return DOCTOR_BINARY_NAMES.map((name) => ({ name, present: false }))
  return probeDoctorBinaries(defaults.which, typeof injectedVersion === "function" ? injectedVersion : defaults.binaryVersion)
}

function runHostVerify(deps: DoriExtDeps): DoriExtCliResult {
  const probes = resolveHostProbeResults(deps)
  const byName = new Map(probes.map((probe) => [probe.name, probe]))
  const lines: string[] = ["host verify:"]
  for (const name of HOST_BINARIES) {
    const probe = byName.get(name)
    if (probe?.present === true) {
      const pathText = probe.path !== undefined ? ` at ${sanitizeProbeField(probe.path, 200) ?? probe.path}` : ""
      const versionText = probe.version !== undefined ? ` (version ${sanitizeProbeField(probe.version, 80) ?? probe.version})` : " (version unknown)"
      lines.push(`${name}: present${pathText}${versionText}`)
    } else {
      lines.push(`${name}: absent (not found on PATH)`)
    }
  }
  return { code: 0, lines }
}

function resolveHostRunner(deps: DoriExtDeps): HostRunner | undefined {
  return deps.hostRunner ?? deps.runner ?? deps.commandRunner
}

interface HostInvokeOutcome {
  ok: boolean
  status?: number | null
  stdout: string
  detail: string
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8")
  return ""
}

async function invokeHostRunner(runner: HostRunner, command: string, args: readonly string[]): Promise<HostInvokeOutcome> {
  let raw: unknown
  try {
    raw = await runner(command, [...args])
  } catch (err) {
    return { ok: false, stdout: "", detail: errorText(err) || "unknown error" }
  }
  if (typeof raw === "string" || raw instanceof Uint8Array) {
    return { ok: true, status: 0, stdout: textOf(raw), detail: "" }
  }
  if (typeof raw === "boolean") {
    return { ok: raw, status: raw ? 0 : 1, stdout: "", detail: raw ? "" : "runner reported failure" }
  }
  if (!isRecord(raw)) {
    return { ok: true, status: 0, stdout: "", detail: "" }
  }
  const result = raw as HostRunResult
  const stdout = textOf(result.stdout)
  if (result.error !== undefined && result.error !== null) {
    return { ok: false, stdout, detail: errorText(result.error) || "unknown error" }
  }
  const status = typeof result.status === "number" ? result.status : null
  if (status !== null && status !== 0) {
    const detail = oneLine(result.stderr ?? "", 200) || oneLine(stdout, 200) || `exited ${status}`
    return { ok: false, status, stdout, detail }
  }
  return { ok: true, status: status ?? 0, stdout, detail: "" }
}

function resolveHostTargets(verb: HostAction, args: readonly string[]): { targets: string[] } | { refusal: DoriExtCliResult } {
  const parsed = parseDoriArgs(args)
  const requested = flagValue(parsed.flags, "binary", "host") ?? parsed.positional[0]
  if (requested === undefined || requested === "") return { targets: [...HOST_BINARIES] }
  if (!(HOST_BINARIES as readonly string[]).includes(requested)) {
    return {
      refusal: usageResult([
        `host ${verb}: unknown binary: ${requested} (valid: ${HOST_BINARIES.join(", ")})`,
        ...DORI_EXT_USAGE,
      ]),
    }
  }
  return { targets: [requested] }
}

// Our update stays print-only by design (DORI-COMPAT-PLAN section 2.1):
// the upstream installer is the updater of record, so the injected
// runner is never invoked for update, with or without a TTY.
function runHostUpdate(targets: readonly string[]): DoriExtCliResult {
  return {
    code: 0,
    lines: [
      "host update: print-only (upstream installer is the updater of record; omo-port does not run it)",
      ...targets.map(
        (binary) => `host update plan: ${binary} ${HOST_ACTION_VERBS.update} via upstream installer driven as-is (not run by omo-port)`,
      ),
    ],
  }
}

async function runHostInstallLike(
  verb: "install" | "uninstall",
  args: readonly string[],
  deps: DoriExtDeps,
): Promise<DoriExtCliResult> {
  const resolved = resolveHostTargets(verb, args)
  if ("refusal" in resolved) return resolved.refusal
  const targets = resolved.targets
  if (!resolveIsTTY(deps)) {
    return {
      code: 1,
      lines: [
        `TTY required; host ${verb} is a TTY-only ceremony; run omo-port host ${verb} in a terminal (upstream installer driven as-is; omo-port downloads nothing)`,
      ],
    }
  }
  const runner = resolveHostRunner(deps)
  if (runner === undefined) {
    return {
      code: 0,
      lines: [
        `host ${verb}: plan only (no upstream runner configured; nothing was run)`,
        ...targets.map((binary) => `host ${verb} plan: ${binary} ${HOST_ACTION_VERBS[verb]} via upstream installer driven as-is`),
      ],
    }
  }
  const lines: string[] = [`host ${verb}: driving upstream installer as-is`]
  let failed = false
  for (const binary of targets) {
    const outcome = await invokeHostRunner(runner, binary, [HOST_ACTION_VERBS[verb]])
    if (outcome.ok) {
      lines.push(`host ${verb}: ${binary} done (upstream installer driven as-is)`)
    } else {
      failed = true
      lines.push(`host ${verb}: refused; ${binary} ${HOST_ACTION_VERBS[verb]} failed: ${outcome.detail || "unknown error"}`)
    }
  }
  return { code: failed ? 1 : 0, lines }
}

function sanitizeServiceUnit(value: string | undefined): string {
  if (value === undefined) return HOST_SERVICE_UNIT
  const trimmed = value.trim()
  return /^[A-Za-z0-9_.@-]+$/.test(trimmed) && !trimmed.startsWith("-") ? trimmed : HOST_SERVICE_UNIT
}

async function runHostServiceStatus(deps: DoriExtDeps): Promise<DoriExtCliResult> {
  const unit = sanitizeServiceUnit(deps.serviceUnit)
  const probeText = `${HOST_SERVICE_COMMAND} ${[...HOST_SERVICE_STATUS_ARGS_PREFIX, unit].join(" ")}`
  const runner = resolveHostRunner(deps)
  if (runner === undefined) {
    return { code: 0, lines: [`host service: unknown (no runner injected; probe: ${probeText})`] }
  }
  const outcome = await invokeHostRunner(runner, HOST_SERVICE_COMMAND, [...HOST_SERVICE_STATUS_ARGS_PREFIX, unit])
  const wordRaw = oneLine(outcome.stdout, 80).toLowerCase()
  const word = /^[a-z][a-z-]*$/.test(wordRaw) ? wordRaw : undefined
  if (outcome.ok) {
    return { code: 0, lines: [`host service: ${word ?? "active"} (${unit})`] }
  }
  return { code: 0, lines: [`host service: ${word ?? "inactive or unavailable"} (${unit})`] }
}

async function runHost(args: readonly string[], deps: DoriExtDeps): Promise<DoriExtCliResult> {
  const sub = args[0]
  if (sub === "verify") return runHostVerify(deps)
  if (sub === "update") {
    const resolved = resolveHostTargets("update", args.slice(1))
    if ("refusal" in resolved) return resolved.refusal
    return runHostUpdate(resolved.targets)
  }
  if (sub === "install" || sub === "uninstall") return runHostInstallLike(sub, args.slice(1), deps)
  if (sub === "service") {
    if (args[1] !== "status") return unknownSubcommand("host service", args[1])
    return runHostServiceStatus(deps)
  }
  return unknownSubcommand("host", sub)
}

// ---------------------------------------------------------------------------
// Crash status: count plus latest allowlisted {at, kind} only
// ---------------------------------------------------------------------------

function crashTimestamp(at: unknown, mtimeMs: number): number {
  if (typeof at === "number" && Number.isFinite(at)) return at
  if (typeof at === "string" && at.trim() !== "") {
    const parsed = Date.parse(at)
    if (Number.isFinite(parsed)) return parsed
  }
  return mtimeMs
}

function runCrashStatus(deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  const dir = typeof deps.crashDir === "string" && deps.crashDir.trim() !== "" ? deps.crashDir : join(dataDir, "crash")
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { code: 0, lines: ["crash status: no crash reports"] }
  }
  const files = names.filter((name) => name.endsWith(".json")).sort()
  if (files.length === 0) return { code: 0, lines: ["crash status: no crash reports"] }
  let latest: { atDisplay: string; kind: string; timestamp: number } | undefined
  for (const name of files) {
    const path = join(dir, name)
    let mtimeMs = 0
    try {
      mtimeMs = statSync(path).mtimeMs
    } catch {
      mtimeMs = 0
    }
    const raw = readJsonSafe<unknown>(path)
    const record = isRecord(raw) ? raw : undefined
    const kind = sanitizeProbeField(record?.["kind"], 80) ?? "unknown"
    const atRaw = record?.["at"]
    const atDisplay =
      typeof atRaw === "string" && atRaw.trim() !== ""
        ? sanitizeProbeField(atRaw, 80) ?? "unknown"
        : typeof atRaw === "number" && Number.isFinite(atRaw)
          ? String(atRaw)
          : new Date(mtimeMs).toISOString()
    const entry = { atDisplay, kind, timestamp: crashTimestamp(atRaw, mtimeMs) }
    if (latest === undefined || entry.timestamp >= latest.timestamp) latest = entry
  }
  if (latest === undefined) return { code: 0, lines: ["crash status: no crash reports"] }
  return {
    code: 0,
    lines: [`crash status: ${files.length} report(s)`, `crash latest: at=${latest.atDisplay} kind=${latest.kind}`],
  }
}

function runCrash(args: readonly string[], deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  if (args[0] === "status") return runCrashStatus(deps, dataDir)
  return unknownSubcommand("crash", args[0])
}

// ---------------------------------------------------------------------------
// Resume status: token presence only, contents never read
// ---------------------------------------------------------------------------

function runResumeStatus(deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  const dir = typeof deps.resumeDir === "string" && deps.resumeDir.trim() !== "" ? deps.resumeDir : join(dataDir, "resume")
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { code: 0, lines: ["resume status: no resume tokens"] }
  }
  const files = names.filter((name) => name.endsWith(".token")).sort()
  if (files.length === 0) return { code: 0, lines: ["resume status: no resume tokens"] }
  const lines: string[] = [`resume status: ${files.length} token(s)`]
  for (const name of files) {
    let mtime = "unknown"
    try {
      mtime = statSync(join(dir, name)).mtime.toISOString()
    } catch {
      mtime = "unknown"
    }
    lines.push(`resume token: ${oneLine(name, 120)} mtime: ${mtime}`)
  }
  return { code: 0, lines }
}

function runResume(args: readonly string[], deps: DoriExtDeps, dataDir: string): DoriExtCliResult {
  if (args[0] === "status") return runResumeStatus(deps, dataDir)
  return unknownSubcommand("resume", args[0])
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Wave 6 CLI extension dispatch for `omo-port heavy|build|agents|host|crash|resume ...`.
 * argv is the full extension argv starting with the group token (a
 * leading literal "dori" or "omo-port" token is also accepted).
 * Returns a CliResult-shaped {code, lines}; never writes to stdout.
 * Unknown subcommands exit 64 with usage lines (migrate dialect).
 */
export async function runDoriExtCli(argv: readonly string[], deps: DoriExtDeps = {}): Promise<DoriExtCliResult> {
  try {
    const args = [...argv]
    if (args[0] === "omo-port" || args[0] === "dori") args.shift()
    const group = args[0]
    const rest = args.slice(1)
    if (group === "help" || group === "-h" || group === "--help") return { code: 0, lines: [...DORI_EXT_USAGE] }
    if (group === undefined || group === "") return usageResult([...DORI_EXT_USAGE])
    if (!(DORI_EXT_COMMANDS as readonly string[]).includes(group)) {
      return usageResult([`unknown subcommand: ${group}`, ...DORI_EXT_USAGE])
    }
    const dataDir = resolveDataDir(deps)
    switch (group as DoriExtCommand) {
      case "heavy":
        return runHeavy(rest, deps, dataDir)
      case "build":
        return runBuild(rest, deps, dataDir)
      case "agents":
        return runAgents(rest, deps, dataDir)
      case "host":
        return await runHost(rest, deps)
      case "crash":
        return runCrash(rest, deps, dataDir)
      case "resume":
        return runResume(rest, deps, dataDir)
    }
  } catch (err) {
    return { code: 1, lines: [`dori-ext: refused; ${errorText(err) || "unknown error"}`] }
  }
}
