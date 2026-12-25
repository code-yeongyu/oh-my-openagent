// dori-watchers (DORI-COMPAT-PLAN 2.2 dori-watchers row, 2.4 duty-loop /
// hourly-loop / host-guard rows, 2.6 daemon placement, 3.4 W3b, 5 K2-adjacent
// W3 exit, 7 W3b exit). Owns the duty tick, the hourly tick, the backlog
// tools, and the host-guard predicate. Tick semantics follow
// assets/prompts/dori/duty.md: kill-switch stop file first, single-writer
// loop lock, inbox flushed as one batch per target, waiting lanes nudged at
// 10 and 20 minutes and escalated at 40, [STUCK] once per stall, lost lanes
// latched once, waiting lanes exempt from lost. No timers live here: the
// companion daemon owns intervals and calls the tick functions exported in
// the "dori-watchers.ticks" service. This module never schedules anything.
//
// TICK SIGNATURES (the daemon lane codes against these exactly):
//
//   dutyTick(deps: DoriTickDeps): Promise<DutyTickResult>
//   hourlyTick(deps: DoriTickDeps): Promise<HourlyTickResult>
//   freshnessSweep(deps: DoriTickDeps): Promise<FreshnessSweepResult>
//
//   interface DoriTickDeps {
//     dataDir: string            // CANONICAL plugin dataDir (= ctx.paths.dataDir).
//                                // The dori store root is join(dataDir, "dori");
//                                // store functions receive that root, never the
//                                // canonical dir. Standalone exports require it.
//     now?: number | (() => number)  // epoch ms, or a clock fn. Defaults Date.now.
//     runtimePort?: unknown      // session-runtime port duck: probe({sessionID})
//                                // or probeSession({sessionID}) or a bare fn.
//     laneStore?: Partial<DoriLaneStorePort>  // per-function overrides of the
//                                // dori-lane-store functions; every method
//                                // receives the dori store root as dataDir.
//     thresholds?: Partial<WatcherThresholds>
//     ghRunner?: GhRunner        // hourly pull stage only; explicit presence
//                                // opts in (a default runner never fires).
//     hourlyPorts?: HourlyPorts  // hourly stage ports (hourlyTick only).
//   }
//
// Bound ticks registered in services accept the same deps with dataDir
// optional: they default to the feature ctx.paths.dataDir, the factory deps
// (now, runtimePort, hourlyPorts, ghRunner), and the ctx.services
// "session-runtime" port probed at call time.
//
// Services registered at init:
//   "dori-watchers.guard"     = { canLaunch } (dori-lanes probes a bare fn or
//                               an object with canLaunch; the object form works,
//                               and "dori-watchers.can-launch" aliases the fn)
//   "dori-watchers.ticks"     = { dutyTick, hourlyTick, freshnessSweep }
//   "dori-watchers.can-launch"= the bound canLaunch predicate fn
// The pure canLaunch export takes (input, probes?, thresholds?) where a
// probes argument of null means no probe source at all (all unavailable).
//
// Host-guard defaults (DEFAULT_GUARD_THRESHOLDS): block when loadavg1m is
// strictly greater than cpuCount * 1.5, when the MemAvailable ratio from
// /proc/meminfo is strictly below 0.10, or when free disk on "/" is strictly
// below 5 GB. A probe that cannot be read (non-Linux, missing /proc, a probe
// fn returning undefined or throwing) never blocks: the result stays allowed
// and labels the gap "probes unavailable: <names>". Thresholds are all
// overridable through WatcherThresholds.
//
// Duty defaults (DEFAULT_DUTY_THRESHOLDS): nudge1 10min, nudge2 20min,
// escalate 40min, stall 30min silence, lost after 60min silence (strictly
// greater) or immediately on a definite probe word of gone or error.
// Escalation enqueues a kind "escalation" inbox entry to the "lead" ref and
// appends a kind "escalation" lane report; nudges enqueue kind "nudge"
// inbox entries to the lane ref. Duty-written report entries restore the
// lane timing fields appendReport would otherwise reset, because only a
// report FROM the lane resets nudge timing (duty.md rule 4). [STUCK] report
// entries do the same restore and are deduped by a signature of
// key|status|lastReportAt stored in watches/stuck.json; a new lane report
// changes the signature and re-arms the marker, exactly once per stall.
//
// Hourly defaults: lock at loop/lock.json with a 5 minute stale takeover,
// askDue when an undecided (candidate or imported) backlog item has been
// pending over 6 hours, run records in loop/runs/<iso-ts>.json with the
// last 168 files kept. Hourly stages are sync, audit, pull, ask, record;
// absent ports are labelled skipped, never faked as success. The pull
// stage with no port but an explicitly injected ghRunner performs the same
// backlog import as the backlog_import tool; the ask stage always computes
// askDue built-in and merges any ask port outcome; the record stage port
// is optional because the tick writes the run record itself.

import { spawnSync } from "node:child_process"
import { cpus } from "node:os"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, statfsSync } from "node:fs"
import { join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import {
  acquireLoopLock,
  atomicWriteJson,
  DoriSdkError,
  readJsonSafe,
  type LoopLockHolder,
} from "../kernel/dori-helpers.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { loadDoriPrompts } from "../prompts/ultrawork-prompts.ts"
import { mapProbeWord } from "./lane-runtime.ts"
import {
  addBacklog,
  BACKLOG_STATUSES,
  importFromGhIssues,
  listBacklog,
  type BacklogItem,
  type BacklogStatus,
  type GhIssueInput,
} from "./dori-backlog.ts"
import {
  ackInbox,
  appendReport,
  enqueueInbox,
  getLane,
  listInbox,
  listLanes,
  updateLane,
  updateLaneStatus,
  type EnqueueInboxInput,
  type InboxEntry,
  type LaneListResult,
  type LaneRecord,
  type LaneReportEntry,
  type LaneStatus,
  type LaneStoreOptions,
  type ListInboxOptions,
  type UpdateLanePatch,
} from "./dori-lane-store.ts"

export const DORI_WATCHERS_TOOLS = [
  "backlog_add",
  "backlog_list",
  "backlog_import",
  "duty_status",
  "duty_stop",
  "duty_resume",
  "loop_status",
] as const

export const DORI_WATCHERS_GUARD_SERVICE_KEY = "dori-watchers.guard"
export const DORI_WATCHERS_CAN_LAUNCH_SERVICE_KEY = "dori-watchers.can-launch"
export const DORI_WATCHERS_TICKS_SERVICE_KEY = "dori-watchers.ticks"
export const SESSION_RUNTIME_SERVICE_KEY = "session-runtime"

export const HOURLY_STAGES = ["sync", "audit", "pull", "ask", "record"] as const
export type HourlyStageName = (typeof HOURLY_STAGES)[number]

// ---------------------------------------------------------------------------
// Types: guard, thresholds, probes
// ---------------------------------------------------------------------------

export interface CanLaunchInput {
  key?: string
  placement?: string
  sessionID?: string
  goal?: string
  [field: string]: unknown
}

export interface GuardResult {
  allowed: boolean
  reasons: string[]
  probesAvailable: boolean
  probes: {
    loadavg?: number
    memFree?: number
    diskFree?: number
    cpuCount: number
  }
  thresholds: {
    loadPerCpu: number
    memAvailableRatioMin: number
    diskFreeGbMin: number
  }
}

/** A probe value is a plain number or a thunk returning one (or undefined). */
export type HostProbeValue = number | (() => number | undefined)

export interface DoriWatchersProbes {
  /** 1-minute load average. Default: first field of /proc/loadavg. */
  loadavg?: HostProbeValue
  /** MemAvailable / MemTotal ratio in [0, 1]. Default: parsed /proc/meminfo. */
  memFree?: HostProbeValue
  /** Free disk space in decimal GB on "/". Default: statfsSync("/"). */
  diskFree?: HostProbeValue
  /** CPU count for the load threshold. Default: os.cpus().length. */
  cpuCount?: HostProbeValue
}

export interface WatcherThresholds {
  loadPerCpu: number
  memAvailableRatioMin: number
  diskFreeGbMin: number
  cpuCount: number
  nudge1Ms: number
  nudge2Ms: number
  escalateMs: number
  stallMs: number
  lostMs: number
  lockStaleMs: number
  askPendingMs: number
  retentionRuns: number
  pullLimit: number
}

export const DEFAULT_GUARD_THRESHOLDS = {
  loadPerCpu: 1.5,
  memAvailableRatioMin: 0.1,
  diskFreeGbMin: 5,
} as const

export const DEFAULT_WATCHER_THRESHOLDS: WatcherThresholds = {
  loadPerCpu: DEFAULT_GUARD_THRESHOLDS.loadPerCpu,
  memAvailableRatioMin: DEFAULT_GUARD_THRESHOLDS.memAvailableRatioMin,
  diskFreeGbMin: DEFAULT_GUARD_THRESHOLDS.diskFreeGbMin,
  cpuCount: 0,
  nudge1Ms: 10 * 60_000,
  nudge2Ms: 20 * 60_000,
  escalateMs: 40 * 60_000,
  stallMs: 30 * 60_000,
  lostMs: 60 * 60_000,
  lockStaleMs: 5 * 60_000,
  askPendingMs: 6 * 60 * 60_000,
  retentionRuns: 168,
  pullLimit: 20,
}

const MINUTE_MS = 60_000

// ---------------------------------------------------------------------------
// Types: tick deps and results
// ---------------------------------------------------------------------------

export interface DoriLaneStorePort {
  listLanes(dataDir: string): LaneListResult
  getLane(dataDir: string, key: string): LaneRecord | undefined
  listInbox(dataDir: string, ref?: string, options?: ListInboxOptions): InboxEntry[]
  enqueueInbox(dataDir: string, ref: string, entry: EnqueueInboxInput, options?: LaneStoreOptions): InboxEntry
  ackInbox(dataDir: string, ref: string, id: string, options?: LaneStoreOptions): InboxEntry
  updateLane(dataDir: string, key: string, patch: UpdateLanePatch, options?: LaneStoreOptions): LaneRecord
  updateLaneStatus(dataDir: string, key: string, status: LaneStatus, options?: LaneStoreOptions): LaneRecord
  appendReport(dataDir: string, key: string, entry: LaneReportEntry, options?: LaneStoreOptions): LaneReportEntry
}

export interface GhRunResult {
  status?: number | null
  stdout?: string | Uint8Array
  stderr?: string | Uint8Array
  error?: unknown
}

/**
 * Injected argv runner for gh. Receives the argv after the binary name, for
 * example ["issue", "list", "--json", "number,title,body", "--limit", "20"].
 * The default runner is spawnSync("gh", argv) with no shell.
 */
export type GhRunner = (argv: readonly string[]) => GhRunResult | Promise<GhRunResult>

export interface HourlyStageInput {
  /** Canonical plugin dataDir. */
  dataDir: string
  /** join(dataDir, "dori"), the store root. */
  doriDir: string
  now: number
}

export interface HourlyStageOutcome {
  status?: string
  detail?: string
  message?: string
  counts?: Record<string, number>
}

export type HourlyStageFn = (
  input: HourlyStageInput,
) => HourlyStageOutcome | string | void | Promise<HourlyStageOutcome | string | void>

export type HourlyStagePort = HourlyStageFn | { run: HourlyStageFn }

export interface HourlyPorts {
  sync?: HourlyStagePort
  audit?: HourlyStagePort
  pull?: HourlyStagePort
  ask?: HourlyStagePort
  record?: HourlyStagePort
}

export interface DoriTickDeps {
  /** Canonical plugin dataDir (= ctx.paths.dataDir). Required standalone. */
  dataDir?: string
  now?: number | (() => number)
  runtimePort?: unknown
  laneStore?: Partial<DoriLaneStorePort>
  thresholds?: Partial<WatcherThresholds>
  ghRunner?: GhRunner
  hourlyPorts?: HourlyPorts
  /** Nudge inbox text template (assets/prompts/dori/nudge.md shape with
   * <key> and <duration> placeholders). Absent keeps the inline fallback. */
  nudgeTemplate?: string
}

export type DutyAction =
  | { type: "flush"; ref: string; count: number; entryIds: string[]; at: number }
  | { type: "nudge"; key: string; nudgeCount: number; waitMs: number; at: number }
  | { type: "escalation"; key: string; waitMs: number; nudgeCount: number; at: number }
  | { type: "stuck"; key: string; waitMs: number; signature: string; at: number }
  | { type: "lost"; key: string; reason: "probe-gone" | "probe-error" | "silence"; waitMs: number; at: number }

export interface DutyTickResult {
  stopped: boolean
  skipped: boolean
  lockedBy?: LoopLockHolder
  at: number
  actions: DutyAction[]
  flushed: Array<{ ref: string; count: number; entryIds: string[] }>
  nudged: string[]
  escalated: string[]
  stuck: string[]
  lost: string[]
}

export interface HourlyStageResult {
  name: HourlyStageName
  status: string
  detail: string
  counts: Record<string, number>
}

export interface HourlyRunRecord {
  startedAt: number
  finishedAt: number
  stages: HourlyStageResult[]
  counts: Record<string, number>
  askDue: boolean
  askDueItems: string[]
  pruned: number
}

export interface HourlyTickResult {
  skipped: boolean
  lockedBy?: LoopLockHolder
  startedAt: number
  finishedAt: number
  runPath?: string
  record?: HourlyRunRecord
  stages: HourlyStageResult[]
  counts: Record<string, number>
  pruned: number
  askDue: boolean
  askDueItems: string[]
}

export interface FreshnessSweepResult {
  stale: string[]
  details: Array<{ key: string; sessionID: string; probe: string }>
  probesAvailable: boolean
  at: number
}

export interface DoriWatchersDeps {
  now?: () => number
  ghRunner?: GhRunner
  probes?: DoriWatchersProbes | null
  thresholds?: Partial<WatcherThresholds>
  runtimePort?: unknown
  hourlyPorts?: HourlyPorts
  /** Default canonical dataDir for bound ticks and tools when ctx has none. */
  dataDir?: string
  /** Prompt text overrides; wins over the staged dori assets. */
  prompts?: { nudge?: string; duty?: string }
  /** Assets root for the generic dori prompt loader (the `assets` dir
   * holding `prompts/`). Omitted means the root resolved from the loader
   * module. */
  promptsRoot?: string
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function usageError(message: string, hint: string): DoriSdkError {
  return new DoriSdkError("usage", message, { hint })
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function resolveNowMs(value: number | (() => number) | undefined): number {
  const raw = typeof value === "function" ? value() : value
  if (raw === undefined) return Date.now()
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw usageError("now must be a finite epoch-millisecond number >= 0", "Pass now as epoch milliseconds or a clock function.")
  }
  return raw
}

function sanitizeThresholds(
  ...layers: Array<Partial<WatcherThresholds> | undefined>
): WatcherThresholds {
  const merged: WatcherThresholds = { ...DEFAULT_WATCHER_THRESHOLDS }
  for (const layer of layers) {
    if (layer === undefined) continue
    for (const key of Object.keys(DEFAULT_WATCHER_THRESHOLDS) as Array<keyof WatcherThresholds>) {
      const value = layer[key]
      if (typeof value === "number" && Number.isFinite(value) && value > 0) merged[key] = value
      else if (value === 0 && (key === "cpuCount")) merged[key] = 0
    }
  }
  if (merged.cpuCount <= 0) {
    const osCount = cpus().length
    merged.cpuCount = osCount > 0 ? osCount : 1
  }
  return merged
}

function outputText(value: string | Uint8Array | undefined): string {
  if (typeof value === "string") return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  return ""
}

const DEFAULT_LANE_STORE: DoriLaneStorePort = {
  listLanes,
  getLane,
  listInbox,
  enqueueInbox,
  ackInbox,
  updateLane,
  updateLaneStatus,
  appendReport,
}

// ---------------------------------------------------------------------------
// Host guard probes
// ---------------------------------------------------------------------------

function readLoadavgFromProc(): number | undefined {
  try {
    const first = readFileSync("/proc/loadavg", "utf8").split(/\s+/)[0]
    const value = first !== undefined ? Number.parseFloat(first) : Number.NaN
    return Number.isFinite(value) && value >= 0 ? value : undefined
  } catch {
    return undefined
  }
}

function readMemAvailableRatioFromProc(): number | undefined {
  try {
    const text = readFileSync("/proc/meminfo", "utf8")
    let available: number | undefined
    let total: number | undefined
    for (const line of text.split("\n")) {
      const match = /^(MemAvailable|MemTotal):\s+(\d+)\s*kB/.exec(line.trim())
      if (match === null) continue
      const kb = Number.parseInt(match[2] ?? "", 10)
      if (!Number.isFinite(kb)) continue
      if (match[1] === "MemAvailable") available = kb
      else total = kb
    }
    if (available === undefined || total === undefined || total <= 0) return undefined
    const ratio = available / total
    return ratio >= 0 && ratio <= 1 ? ratio : undefined
  } catch {
    return undefined
  }
}

function readDiskFreeGbFromStatfs(): number | undefined {
  try {
    const stats = statfsSync("/")
    const bytes = stats.bavail * stats.bsize
    return Number.isFinite(bytes) && bytes >= 0 ? bytes / 1_000_000_000 : undefined
  } catch {
    return undefined
  }
}

function probeNumber(raw: HostProbeValue | undefined): number | undefined {
  if (raw === undefined) return undefined
  try {
    const value = typeof raw === "function" ? raw() : raw
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
  } catch {
    return undefined
  }
}

function resolveProbes(
  injected: DoriWatchersProbes | null | undefined,
): { loadavg?: number; memFree?: number; diskFree?: number; cpuCount?: number } {
  if (injected === null) return {}
  if (injected !== undefined) {
    return {
      loadavg: probeNumber(injected.loadavg),
      memFree: probeNumber(injected.memFree),
      diskFree: probeNumber(injected.diskFree),
      cpuCount: probeNumber(injected.cpuCount),
    }
  }
  return {
    loadavg: readLoadavgFromProc(),
    memFree: readMemAvailableRatioFromProc(),
    diskFree: readDiskFreeGbFromStatfs(),
    cpuCount: cpus().length > 0 ? cpus().length : undefined,
  }
}

/**
 * Pure host-guard predicate. Breaches block; unavailable probes never block
 * and are labelled in reasons. When the probes argument is undefined the
 * real /proc and statfs sources run; null disables every source. A provided
 * probes object is the complete source (missing fields are unavailable),
 * except cpuCount, which falls back to thresholds, then os.cpus().
 */
export function canLaunch(
  input: CanLaunchInput = {},
  probes?: DoriWatchersProbes | null,
  thresholds?: Partial<WatcherThresholds>,
): GuardResult {
  void input
  const resolved = sanitizeThresholds(thresholds)
  const values = resolveProbes(probes)
  const cpuCount = values.cpuCount ?? (resolved.cpuCount > 0 ? resolved.cpuCount : 1)
  const loadLimit = cpuCount * resolved.loadPerCpu
  const breaches: string[] = []
  const unavailable: string[] = []
  if (values.loadavg === undefined) unavailable.push("loadavg")
  else if (values.loadavg > loadLimit) {
    breaches.push(`loadavg1m ${values.loadavg} exceeds cpuCount ${cpuCount} x loadPerCpu ${resolved.loadPerCpu}`)
  }
  if (values.memFree === undefined || values.memFree > 1) unavailable.push("memFree")
  else if (values.memFree < resolved.memAvailableRatioMin) {
    breaches.push(`memAvailable ratio ${values.memFree} below minimum ${resolved.memAvailableRatioMin}`)
  }
  if (values.diskFree === undefined) unavailable.push("diskFree")
  else if (values.diskFree < resolved.diskFreeGbMin) {
    breaches.push(`disk free ${values.diskFree} GB below minimum ${resolved.diskFreeGbMin} GB`)
  }
  const reasons = [...breaches]
  if (unavailable.length > 0) reasons.push(`probes unavailable: ${unavailable.join(", ")}`)
  return {
    allowed: breaches.length === 0,
    reasons,
    probesAvailable: unavailable.length === 0,
    probes: {
      ...(values.loadavg !== undefined ? { loadavg: values.loadavg } : {}),
      ...(values.memFree !== undefined && values.memFree <= 1 ? { memFree: values.memFree } : {}),
      ...(values.diskFree !== undefined ? { diskFree: values.diskFree } : {}),
      cpuCount,
    },
    thresholds: {
      loadPerCpu: resolved.loadPerCpu,
      memAvailableRatioMin: resolved.memAvailableRatioMin,
      diskFreeGbMin: resolved.diskFreeGbMin,
    },
  }
}

// ---------------------------------------------------------------------------
// Path helpers (canonical dataDir in, dori store root derived)
// ---------------------------------------------------------------------------

function doriDirOf(canonicalDataDir: string): string {
  if (typeof canonicalDataDir !== "string" || canonicalDataDir.trim() === "") {
    throw usageError("tick deps require a non-empty dataDir", "Pass dataDir as the canonical plugin dataDir (ctx.paths.dataDir).")
  }
  return join(canonicalDataDir, "dori")
}

function stopFilePath(doriDir: string): string {
  return join(doriDir, "duty", "stop.json")
}

function loopLockPath(doriDir: string): string {
  return join(doriDir, "loop", "lock.json")
}

function loopRunsDir(doriDir: string): string {
  return join(doriDir, "loop", "runs")
}

function stuckStatePath(doriDir: string): string {
  return join(doriDir, "watches", "stuck.json")
}

function lastDutyTickPath(doriDir: string): string {
  return join(doriDir, "watches", "last-duty-tick.json")
}

interface StuckStateFile {
  version: number
  lanes: Record<string, { signature: string; markedAt: number; status: string; lastReportAt: number }>
}

function readStuckState(path: string): StuckStateFile {
  const raw = readJsonSafe<unknown>(path)
  if (!isRecord(raw) || !isRecord(raw["lanes"])) return { version: 1, lanes: {} }
  const lanes: StuckStateFile["lanes"] = {}
  for (const [key, value] of Object.entries(raw["lanes"])) {
    if (!isRecord(value) || typeof value["signature"] !== "string") continue
    lanes[key] = {
      signature: value["signature"],
      markedAt: finiteNonNegative(value["markedAt"]) ?? 0,
      status: typeof value["status"] === "string" ? value["status"] : "",
      lastReportAt: finiteNonNegative(value["lastReportAt"]) ?? 0,
    }
  }
  return { version: 1, lanes }
}

function busyHolder(err: unknown): LoopLockHolder | undefined {
  if (!(err instanceof DoriSdkError) || err.kind !== "busy") return undefined
  const details = err.details
  if (!isRecord(details) || !isRecord(details["holder"])) return undefined
  const holder = details["holder"]
  return {
    pid: typeof holder["pid"] === "number" ? holder["pid"] : -1,
    hostname: typeof holder["hostname"] === "string" ? holder["hostname"] : "unknown",
    acquiredAt: typeof holder["acquiredAt"] === "number" ? holder["acquiredAt"] : 0,
    token: typeof holder["token"] === "string" ? holder["token"] : "",
  }
}

// ---------------------------------------------------------------------------
// Runtime probe duck (session-runtime port)
// ---------------------------------------------------------------------------

type AnyFn = (this: unknown, ...args: unknown[]) => unknown

function getFn(obj: unknown, names: readonly string[]): AnyFn | undefined {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) return undefined
  for (const name of names) {
    const value = (obj as Record<string, unknown>)[name]
    if (typeof value === "function") return value as unknown as AnyFn
  }
  return undefined
}

function notFoundish(text: string): boolean {
  return /not found|no such|does not exist|unknown session|unknown pane|can't find|cannot find|404/i.test(text)
}

interface SessionProbeOutcome {
  absent: boolean
  word?: string
}

/**
 * Probes one session through the runtime port duck. Only a definite word of
 * gone or error (or a not-found error) counts; a port that merely refuses
 * (backend unavailable shapes) is inconclusive and never marks a lane lost.
 */
export async function probeSessionWord(runtimePort: unknown, sessionID: string): Promise<SessionProbeOutcome> {
  if (runtimePort === undefined || runtimePort === null) return { absent: true }
  let fn = getFn(runtimePort, ["probe", "probeSession"])
  if (fn === undefined && typeof runtimePort === "function") fn = runtimePort as unknown as AnyFn
  if (fn === undefined) return { absent: true }
  let raw: unknown
  try {
    raw = await fn.call(runtimePort, { sessionID })
  } catch (err) {
    const text = errorText(err)
    return notFoundish(text) ? { absent: false, word: "gone" } : { absent: false, word: "error-inconclusive" }
  }
  if (typeof raw === "string") {
    const word = mapProbeWord(raw)
    return { absent: false, word }
  }
  if (isRecord(raw)) {
    const explicit = typeof raw["probe"] === "string" ? raw["probe"] : typeof raw["state"] === "string" ? raw["state"] : typeof raw["word"] === "string" ? raw["word"] : undefined
    if (explicit !== undefined) return { absent: false, word: mapProbeWord(explicit) }
    const word = mapProbeWord(raw)
    if (word === "gone" || word === "error") return { absent: false, word }
    if (raw["ok"] === true) return { absent: false, word }
    if (raw["ok"] === false) {
      const text = typeof raw["error"] === "string" ? raw["error"] : ""
      if (notFoundish(text)) return { absent: false, word: "gone" }
      return { absent: false, word: "error-inconclusive" }
    }
    return { absent: false, word }
  }
  if (raw === undefined || raw === null) return { absent: false, word: "unknown" }
  return { absent: false, word: mapProbeWord(raw) }
}

// ---------------------------------------------------------------------------
// Tick core plumbing
// ---------------------------------------------------------------------------

interface ResolvedTick {
  canonicalDataDir: string
  doriDir: string
  nowMs: number
  runtimePort: unknown
  laneStore: DoriLaneStorePort
  thresholds: WatcherThresholds
  ghRunner?: GhRunner
  hourlyPorts?: HourlyPorts
  nudgeTemplate?: string
}

function resolveLaneStore(override: Partial<DoriLaneStorePort> | undefined): DoriLaneStorePort {
  return { ...DEFAULT_LANE_STORE, ...(override ?? {}) }
}

function resolveTick(deps: DoriTickDeps, defaults?: Partial<DoriTickDeps>): ResolvedTick {
  const canonicalDataDir = deps.dataDir ?? defaults?.dataDir ?? ""
  const thresholds = sanitizeThresholds(defaults?.thresholds, deps.thresholds)
  return {
    canonicalDataDir,
    doriDir: doriDirOf(canonicalDataDir),
    nowMs: resolveNowMs(deps.now ?? defaults?.now),
    runtimePort: deps.runtimePort ?? defaults?.runtimePort,
    laneStore: resolveLaneStore(deps.laneStore ?? defaults?.laneStore),
    thresholds,
    ghRunner: deps.ghRunner ?? defaults?.ghRunner,
    hourlyPorts: deps.hourlyPorts ?? defaults?.hourlyPorts,
    nudgeTemplate: deps.nudgeTemplate ?? defaults?.nudgeTemplate,
  }
}

function buildNudgeText(tick: ResolvedTick, lane: LaneRecord, nextCount: number, waitMs: number): string {
  const template = tick.nudgeTemplate
  if (template !== undefined && template.trim() !== "") {
    const text = template
      .split("<key>")
      .join(lane.key)
      .split("<duration>")
      .join(formatMinutes(waitMs))
      .trimEnd()
    if (text.trim() !== "") return text
  }
  return `[dori duty] Nudge ${nextCount} for lane "${lane.key}": waiting ${formatMinutes(waitMs)} with no new report. Please send a lane report when you can.`
}

function waitingBasisMs(lane: LaneRecord): number {
  return Math.max(lane.lastActivityAt, lane.lastReportAt ?? 0, lane.createdAt)
}

function freshnessBasisMs(lane: LaneRecord): number {
  return Math.max(lane.lastActivityAt, lane.lastReportAt ?? 0)
}

function formatMinutes(ms: number): string {
  return `${Math.round(ms / MINUTE_MS)}min`
}

/**
 * Appends a duty-written report entry, then restores the lane timing fields
 * appendReport resets (nudge counters and activity stamps), since duty.md
 * resets nudge timing only on a report FROM the lane. Returns the restored
 * lastReportAt (the lane lastActivityAt when the lane never reported).
 */
function appendDutyReportRestoringTiming(
  tick: ResolvedTick,
  lane: LaneRecord,
  entry: { text: string; kind: string },
  preserved: { nudgeCount: number; lastNudgeAt?: number },
): number {
  const restoredLastReportAt = lane.lastReportAt ?? lane.lastActivityAt
  try {
    tick.laneStore.appendReport(
      tick.doriDir,
      lane.key,
      { text: entry.text, kind: entry.kind, at: tick.nowMs },
      { now: tick.nowMs },
    )
  } catch {
    return restoredLastReportAt
  }
  try {
    tick.laneStore.updateLane(
      tick.doriDir,
      lane.key,
      {
        lastActivityAt: lane.lastActivityAt,
        lastReportAt: restoredLastReportAt,
        nudgeCount: preserved.nudgeCount,
        ...(preserved.lastNudgeAt !== undefined ? { lastNudgeAt: preserved.lastNudgeAt } : {}),
      },
      { now: tick.nowMs },
    )
  } catch {
    // The journal entry landed; a failed restore leaves the counters reset,
    // which the next lane report would do anyway. Never block the tick.
  }
  return restoredLastReportAt
}

// ---------------------------------------------------------------------------
// dutyTick
// ---------------------------------------------------------------------------

async function runDutyTick(tick: ResolvedTick): Promise<DutyTickResult> {
  const { doriDir, nowMs, thresholds } = tick
  const empty: DutyTickResult = {
    stopped: false,
    skipped: false,
    at: nowMs,
    actions: [],
    flushed: [],
    nudged: [],
    escalated: [],
    stuck: [],
    lost: [],
  }
  if (existsSync(stopFilePath(doriDir))) {
    return { ...empty, stopped: true }
  }
  let lock: ReturnType<typeof acquireLoopLock>
  try {
    lock = acquireLoopLock(loopLockPath(doriDir), { staleMs: thresholds.lockStaleMs, now: () => nowMs })
  } catch (err) {
    const holder = busyHolder(err)
    if (holder !== undefined) return { ...empty, skipped: true, lockedBy: holder }
    if (err instanceof DoriSdkError && err.kind === "busy") return { ...empty, skipped: true }
    throw err
  }

  const actions: DutyAction[] = []
  const flushed: DutyTickResult["flushed"] = []
  const nudged: string[] = []
  const escalated: string[] = []
  const stuck: string[] = []
  const lost: string[] = []

  try {
    // Flush inbox as one batch per target, oldest first.
    try {
      const queued = tick.laneStore.listInbox(doriDir, undefined, { state: "queued" })
      const byRef = new Map<string, InboxEntry[]>()
      for (const entry of queued) {
        const group = byRef.get(entry.ref) ?? []
        group.push(entry)
        byRef.set(entry.ref, group)
      }
      for (const ref of [...byRef.keys()].sort()) {
        const group = (byRef.get(ref) ?? []).sort((a, b) => (a.at !== b.at ? a.at - b.at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        const entryIds: string[] = []
        for (const entry of group) {
          try {
            tick.laneStore.ackInbox(doriDir, ref, entry.id, { now: nowMs })
            entryIds.push(entry.id)
          } catch {
            // One entry failing does not block other targets or entries.
          }
        }
        if (entryIds.length > 0) {
          flushed.push({ ref, count: entryIds.length, entryIds })
          actions.push({ type: "flush", ref, count: entryIds.length, entryIds, at: nowMs })
        }
      }
    } catch {
      // Inbox unreadable this tick: nudges and detection still run below.
    }

    const stuckState = readStuckState(stuckStatePath(doriDir))
    let stuckChanged = false
    let lanes: LaneRecord[] = []
    try {
      lanes = tick.laneStore.listLanes(doriDir).lanes
    } catch {
      lanes = []
    }

    for (const lane of lanes) {
      try {
        await processDutyLane(tick, lane, { actions, nudged, escalated, stuck, lost, stuckState, onStuckChanged: () => { stuckChanged = true } })
      } catch {
        // One lane failing never blocks the rest of the tick.
      }
    }

    if (stuckChanged) {
      try {
        atomicWriteJson(stuckStatePath(doriDir), stuckState)
      } catch {
        // The in-memory marks still produced this tick's report.
      }
    }
    try {
      atomicWriteJson(lastDutyTickPath(doriDir), {
        at: nowMs,
        nudged: [...nudged],
        escalated: [...escalated],
        stuck: [...stuck],
        lost: [...lost],
        flushedTargets: flushed.length,
        flushedEntries: flushed.reduce((sum, batch) => sum + batch.count, 0),
        actionCount: actions.length,
      })
    } catch {
      // Tick reporting is best effort; duty_status tolerates a missing file.
    }
    return { ...empty, actions, flushed, nudged, escalated, stuck, lost }
  } finally {
    lock.release()
  }
}

interface DutyLaneCollector {
  actions: DutyAction[]
  nudged: string[]
  escalated: string[]
  stuck: string[]
  lost: string[]
  stuckState: StuckStateFile
  onStuckChanged(): void
}

async function processDutyLane(
  tick: ResolvedTick,
  lane: LaneRecord,
  collector: DutyLaneCollector,
): Promise<void> {
  const { doriDir, nowMs, thresholds } = tick
  const { actions } = collector
  let currentNudgeCount = lane.nudgeCount
  let currentLastNudgeAt = lane.lastNudgeAt

  if (lane.status === "waiting") {
    const basis = waitingBasisMs(lane)
    const waitMs = Math.max(0, nowMs - basis)
    const tier =
      waitMs >= thresholds.escalateMs ? 3 : waitMs >= thresholds.nudge2Ms ? 2 : waitMs >= thresholds.nudge1Ms ? 1 : 0
    let sentNudge = false
    while (currentNudgeCount < tier) {
      const nextCount = currentNudgeCount + 1
      if (nextCount >= 3) {
        try {
          tick.laneStore.enqueueInbox(
            doriDir,
            "lead",
            {
              text: `[ESCALATION] Lane "${lane.key}" has been waiting ${formatMinutes(waitMs)} with no new report. Last report at ${lane.lastReportAt !== undefined ? new Date(lane.lastReportAt).toISOString() : "never"}. Nudges already sent: ${currentNudgeCount}. Duty does not judge the work; the lead decides the next step.`,
              from: "dori-watchers",
              at: nowMs,
              kind: "escalation",
              laneKey: lane.key,
              waitMs,
            },
            { now: nowMs },
          )
        } catch {
          // Journal entry below still records the escalation.
        }
        appendDutyReportRestoringTiming(
          tick,
          lane,
          {
            text: `[ESCALATED] Lane "${lane.key}" waiting ${formatMinutes(waitMs)}; escalated to the lead after ${currentNudgeCount} nudge(s). Last report: ${lane.lastReportAt !== undefined ? new Date(lane.lastReportAt).toISOString() : "never"}.`,
            kind: "escalation",
          },
          { nudgeCount: currentNudgeCount, lastNudgeAt: currentLastNudgeAt },
        )
        if (!collector.escalated.includes(lane.key)) collector.escalated.push(lane.key)
        actions.push({ type: "escalation", key: lane.key, waitMs, nudgeCount: 3, at: nowMs })
      } else {
        try {
          tick.laneStore.enqueueInbox(
            doriDir,
            lane.key,
            {
              text: buildNudgeText(tick, lane, nextCount, waitMs),
              from: "dori-watchers",
              at: nowMs,
              kind: "nudge",
              nudgeCount: nextCount,
            },
            { now: nowMs },
          )
        } catch {
          // The counter below still advances so the schedule does not spin.
        }
        sentNudge = true
        actions.push({ type: "nudge", key: lane.key, nudgeCount: nextCount, waitMs, at: nowMs })
      }
      currentNudgeCount = nextCount
      currentLastNudgeAt = nowMs
      try {
        tick.laneStore.updateLane(doriDir, lane.key, { nudgeCount: currentNudgeCount, lastNudgeAt: nowMs }, { now: nowMs })
      } catch {
        // Lane vanished mid tick; counters are moot.
      }
    }
    if (sentNudge && !collector.nudged.includes(lane.key)) collector.nudged.push(lane.key)
  }

  if (lane.status === "working" || lane.status === "waiting") {
    const basis = freshnessBasisMs(lane)
    const silenceMs = Math.max(0, nowMs - basis)
    if (silenceMs >= thresholds.stallMs) {
      const restoredLastReportAt = lane.lastReportAt ?? lane.lastActivityAt
      const signature = `${lane.key}|${lane.status}|${restoredLastReportAt}`
      if (collector.stuckState.lanes[lane.key]?.signature !== signature) {
        appendDutyReportRestoringTiming(
          tick,
          lane,
          {
            text: `[STUCK] Lane "${lane.key}" (${lane.status}) shows no progress and no report for ${formatMinutes(silenceMs)}.`,
            kind: "stuck",
          },
          { nudgeCount: currentNudgeCount, lastNudgeAt: currentLastNudgeAt },
        )
        collector.stuckState.lanes[lane.key] = {
          signature,
          markedAt: nowMs,
          status: lane.status,
          lastReportAt: restoredLastReportAt,
        }
        collector.onStuckChanged()
        if (!collector.stuck.includes(lane.key)) collector.stuck.push(lane.key)
        actions.push({ type: "stuck", key: lane.key, waitMs: silenceMs, signature, at: nowMs })
      }
    }
  }

  if (lane.status === "working") {
    const silenceMs = Math.max(0, nowMs - freshnessBasisMs(lane))
    let reason: DutyAction & { type: "lost" } | undefined
    if (lane.sessionID !== undefined) {
      const probe = await probeSessionWord(tick.runtimePort, lane.sessionID)
      if (!probe.absent && probe.word === "gone") {
        reason = { type: "lost", key: lane.key, reason: "probe-gone", waitMs: silenceMs, at: nowMs }
      } else if (!probe.absent && probe.word === "error") {
        reason = { type: "lost", key: lane.key, reason: "probe-error", waitMs: silenceMs, at: nowMs }
      }
    }
    if (reason === undefined && silenceMs > thresholds.lostMs) {
      reason = { type: "lost", key: lane.key, reason: "silence", waitMs: silenceMs, at: nowMs }
    }
    if (reason !== undefined) {
      try {
        tick.laneStore.updateLaneStatus(doriDir, lane.key, "lost", { now: nowMs })
        if (!collector.lost.includes(lane.key)) collector.lost.push(lane.key)
        actions.push(reason)
      } catch {
        // Lane vanished mid tick; nothing to latch.
      }
    }
  }
}

export async function dutyTick(deps: DoriTickDeps): Promise<DutyTickResult> {
  return runDutyTick(resolveTick(deps))
}

// ---------------------------------------------------------------------------
// freshnessSweep (read-only; dutyTick owns mutation)
// ---------------------------------------------------------------------------

async function runFreshnessSweep(tick: ResolvedTick): Promise<FreshnessSweepResult> {
  const stale: string[] = []
  const details: FreshnessSweepResult["details"] = []
  let probesAvailable = false
  let lanes: LaneRecord[] = []
  try {
    lanes = tick.laneStore.listLanes(tick.doriDir).lanes
  } catch {
    lanes = []
  }
  for (const lane of lanes) {
    if (lane.status !== "working" || lane.sessionID === undefined) continue
    const probe = await probeSessionWord(tick.runtimePort, lane.sessionID)
    if (!probe.absent) probesAvailable = true
    if (!probe.absent && (probe.word === "gone" || probe.word === "error")) {
      stale.push(lane.key)
      details.push({ key: lane.key, sessionID: lane.sessionID, probe: probe.word })
    }
  }
  return { stale, details, probesAvailable, at: tick.nowMs }
}

export async function freshnessSweep(deps: DoriTickDeps): Promise<FreshnessSweepResult> {
  return runFreshnessSweep(resolveTick(deps))
}

// ---------------------------------------------------------------------------
// gh backlog import (shared by the tool and the hourly pull stage)
// ---------------------------------------------------------------------------

export const BACKLOG_IMPORT_GH_ARGV = (limit: number): string[] => [
  "issue",
  "list",
  "--json",
  "number,title,body",
  "--limit",
  String(limit),
]

function defaultGhRunner(argv: readonly string[]): GhRunResult {
  try {
    const res = spawnSync("gh", [...argv], { encoding: "utf8" })
    return {
      status: res.status,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
      stderr: typeof res.stderr === "string" ? res.stderr : "",
      ...(res.error !== undefined ? { error: res.error } : {}),
    }
  } catch (err) {
    return { status: null, stdout: "", stderr: "", error: err }
  }
}

interface GhImportOutcome {
  ok: boolean
  code?: string
  error?: string
  added: BacklogItem[]
  skippedExisting: BacklogItem[]
  needsPlacement: BacklogItem[]
  skippedMalformed: number
  argv: string[]
}

async function runGhBacklogImport(input: {
  doriDir: string
  ghRunner: GhRunner
  limit: number
  nowMs: number
}): Promise<GhImportOutcome> {
  const argv = BACKLOG_IMPORT_GH_ARGV(input.limit)
  let raw: GhRunResult
  try {
    raw = await input.ghRunner(argv)
  } catch (err) {
    return {
      ok: false,
      code: "gh_unavailable",
      error: `gh binary not available: ${errorText(err)}`,
      added: [],
      skippedExisting: [],
      needsPlacement: [],
      skippedMalformed: 0,
      argv,
    }
  }
  const result: GhRunResult = isRecord(raw) ? raw : { status: 0, stdout: "" }
  const stdout = outputText(result.stdout)
  const stderr = outputText(result.stderr).trim()
  if (result.error !== undefined && result.error !== null) {
    return {
      ok: false,
      code: "gh_unavailable",
      error: `gh binary not available: ${errorText(result.error)}`,
      added: [],
      skippedExisting: [],
      needsPlacement: [],
      skippedMalformed: 0,
      argv,
    }
  }
  if (typeof result.status === "number" && result.status !== 0) {
    return {
      ok: false,
      code: "gh_failed",
      error: `gh issue list exited ${result.status}${stderr !== "" ? `: ${stderr}` : ""}`,
      added: [],
      skippedExisting: [],
      needsPlacement: [],
      skippedMalformed: 0,
      argv,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim() === "" ? "[]" : stdout)
  } catch (err) {
    return {
      ok: false,
      code: "gh_output_unparseable",
      error: `gh issue list output is not JSON: ${errorText(err)}`,
      added: [],
      skippedExisting: [],
      needsPlacement: [],
      skippedMalformed: 0,
      argv,
    }
  }
  const listRaw: unknown = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed["issues"])
      ? parsed["issues"]
      : isRecord(parsed) && Array.isArray(parsed["items"])
        ? parsed["items"]
        : isRecord(parsed) && Array.isArray(parsed["data"])
          ? parsed["data"]
          : undefined
  if (listRaw === undefined) {
    return {
      ok: false,
      code: "gh_output_unparseable",
      error: "gh issue list output is not an issue array",
      added: [],
      skippedExisting: [],
      needsPlacement: [],
      skippedMalformed: 0,
      argv,
    }
  }
  const issues: GhIssueInput[] = []
  let skippedMalformed = 0
  for (const entry of listRaw as unknown[]) {
    if (!isRecord(entry)) {
      skippedMalformed += 1
      continue
    }
    const number = entry["number"]
    const title = entry["title"]
    if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || typeof title !== "string" || title.trim() === "") {
      skippedMalformed += 1
      continue
    }
    const body = typeof entry["body"] === "string" ? entry["body"] : ""
    issues.push({ number, title: title.trim(), body })
  }
  const imported = importFromGhIssues(input.doriDir, issues, { now: input.nowMs })
  return {
    ok: true,
    added: imported.added,
    skippedExisting: imported.skippedExisting,
    needsPlacement: imported.needsPlacement,
    skippedMalformed,
    argv,
  }
}

// ---------------------------------------------------------------------------
// hourlyTick
// ---------------------------------------------------------------------------

function stageFnOf(port: HourlyStagePort | undefined): HourlyStageFn | undefined {
  if (port === undefined) return undefined
  if (typeof port === "function") return port
  if (isRecord(port) && typeof port["run"] === "function") return port["run"] as HourlyStageFn
  return undefined
}

async function runStagePort(
  name: HourlyStageName,
  fn: HourlyStageFn,
  input: HourlyStageInput,
): Promise<HourlyStageResult> {
  try {
    const raw: unknown = await fn(input)
    if (typeof raw === "string") return { name, status: "ok", detail: raw, counts: {} }
    if (isRecord(raw)) {
      const status = typeof raw["status"] === "string" && raw["status"] !== "" ? raw["status"] : "ok"
      const detail =
        typeof raw["detail"] === "string" ? raw["detail"] : typeof raw["message"] === "string" ? raw["message"] : "completed"
      const counts: Record<string, number> = {}
      if (isRecord(raw["counts"])) {
        for (const [key, value] of Object.entries(raw["counts"])) {
          if (typeof value === "number" && Number.isFinite(value)) counts[key] = value
        }
      }
      return { name, status, detail, counts }
    }
    return { name, status: "ok", detail: "completed", counts: {} }
  } catch (err) {
    return { name, status: "failed", detail: errorText(err), counts: {} }
  }
}

function runFileName(startedAt: number): string {
  return `${new Date(startedAt).toISOString().replace(/[:.]/g, "-")}.json`
}

function pruneRunFiles(runsDir: string, retention: number, keepPath: string): number {
  let names: string[]
  try {
    names = readdirSync(runsDir).filter((name) => name.endsWith(".json"))
  } catch {
    return 0
  }
  if (names.length <= retention) return 0
  const decorated = names.map((name) => {
    let mtimeMs = 0
    try {
      mtimeMs = statSync(join(runsDir, name)).mtimeMs
    } catch {
      mtimeMs = 0
    }
    return { name, path: join(runsDir, name), mtimeMs }
  })
  decorated.sort((a, b) => (a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  let pruned = 0
  for (const entry of decorated) {
    if (names.length - pruned <= retention) break
    if (entry.path === keepPath) continue
    try {
      rmSync(entry.path, { force: true })
      pruned += 1
    } catch {
      // A stubborn file stays; retention is best effort per file.
    }
  }
  return pruned
}

async function runHourlyTick(tick: ResolvedTick, ghRunnerInjected: boolean): Promise<HourlyTickResult> {
  const { doriDir, nowMs, thresholds } = tick
  const startedAt = nowMs
  let lock: ReturnType<typeof acquireLoopLock>
  try {
    lock = acquireLoopLock(loopLockPath(doriDir), { staleMs: thresholds.lockStaleMs, now: () => nowMs })
  } catch (err) {
    const holder = busyHolder(err)
    if (holder !== undefined) {
      return { skipped: true, lockedBy: holder, startedAt, finishedAt: nowMs, stages: [], counts: {}, pruned: 0, askDue: false, askDueItems: [] }
    }
    if (err instanceof DoriSdkError && err.kind === "busy") {
      return { skipped: true, startedAt, finishedAt: nowMs, stages: [], counts: {}, pruned: 0, askDue: false, askDueItems: [] }
    }
    throw err
  }

  try {
    const stageInput: HourlyStageInput = { dataDir: tick.canonicalDataDir, doriDir, now: nowMs }
    const ports = tick.hourlyPorts ?? {}
    const stages: HourlyStageResult[] = []
    let askDue = false
    let askDueItems: string[] = []

    for (const name of HOURLY_STAGES) {
      const fn = stageFnOf(ports[name])
      if (name === "ask") {
        // Built-in ask computation always runs against the backlog store.
        let pending: BacklogItem[] = []
        try {
          pending = listBacklog(doriDir).items.filter(
            (item) => (item.status === "candidate" || item.status === "imported") && nowMs - item.createdAt > thresholds.askPendingMs,
          )
        } catch {
          pending = []
        }
        askDueItems = pending.map((item) => item.id)
        askDue = askDueItems.length > 0
        const builtIn: HourlyStageResult = {
          name,
          status: askDue ? "due" : "ok",
          detail: askDue
            ? `askDue: ${askDueItems.length} undecided backlog item(s) pending over ${Math.round(thresholds.askPendingMs / 3_600_000)}h: ${askDueItems.join(", ")}`
            : "no undecided backlog items pending over the ask threshold",
          counts: { askDueItems: askDueItems.length, askDue: askDue ? 1 : 0 },
        }
        if (fn !== undefined) {
          const portResult = await runStagePort(name, fn, stageInput)
          stages.push({
            name,
            status: portResult.status === "failed" ? "failed" : builtIn.status,
            detail: portResult.detail === "completed" ? builtIn.detail : `${builtIn.detail}; ask port: ${portResult.detail}`,
            counts: { ...portResult.counts, ...builtIn.counts },
          })
        } else {
          stages.push(builtIn)
        }
        continue
      }
      if (fn !== undefined) {
        stages.push(await runStagePort(name, fn, stageInput))
        continue
      }
      if (name === "pull" && ghRunnerInjected && tick.ghRunner !== undefined) {
        const outcome = await runGhBacklogImport({
          doriDir,
          ghRunner: tick.ghRunner,
          limit: thresholds.pullLimit,
          nowMs,
        })
        if (!outcome.ok) {
          const absent = outcome.code === "gh_unavailable"
          stages.push({
            name,
            status: absent ? "skipped" : "failed",
            detail: absent ? `pull skipped: ${outcome.error ?? "gh unavailable"}` : (outcome.error ?? "gh import failed"),
            counts: {},
          })
        } else {
          stages.push({
            name,
            status: "ok",
            detail: `imported ${outcome.added.length} issue(s), skipped ${outcome.skippedExisting.length} existing, ${outcome.needsPlacement.length} need placement`,
            counts: {
              added: outcome.added.length,
              skippedExisting: outcome.skippedExisting.length,
              needsPlacement: outcome.needsPlacement.length,
              skippedMalformed: outcome.skippedMalformed,
            },
          })
        }
        continue
      }
      if (name === "record") {
        stages.push({ name, status: "skipped", detail: "no record port configured; run record written by the hourly tick", counts: {} })
        continue
      }
      stages.push({ name, status: "skipped", detail: `no ${name} port configured`, counts: {} })
    }

    const finishedAt = nowMs
    const counts: Record<string, number> = {}
    for (const stage of stages) {
      for (const [key, value] of Object.entries(stage.counts)) counts[key] = (counts[key] ?? 0) + value
    }
    counts.stagesRun = stages.filter((stage) => stage.status === "ok" || stage.status === "due").length
    counts.stagesSkipped = stages.filter((stage) => stage.status === "skipped").length
    counts.stagesFailed = stages.filter((stage) => stage.status === "failed").length

    const runsDir = loopRunsDir(doriDir)
    mkdirSync(runsDir, { recursive: true })
    const runPath = join(runsDir, runFileName(startedAt))
    const record: HourlyRunRecord = {
      startedAt,
      finishedAt,
      stages,
      counts: { ...counts },
      askDue,
      askDueItems,
      pruned: 0,
    }
    atomicWriteJson(runPath, record)
    const pruned = pruneRunFiles(runsDir, thresholds.retentionRuns, runPath)
    record.pruned = pruned
    counts.pruned = pruned
    record.counts = { ...counts }
    // Rewrite so the persisted record carries the final pruned count.
    atomicWriteJson(runPath, record)

    return {
      skipped: false,
      startedAt,
      finishedAt,
      runPath,
      record,
      stages,
      counts,
      pruned,
      askDue,
      askDueItems,
    }
  } finally {
    lock.release()
  }
}

export async function hourlyTick(deps: DoriTickDeps): Promise<HourlyTickResult> {
  return runHourlyTick(resolveTick(deps), deps.ghRunner !== undefined)
}

// ---------------------------------------------------------------------------
// Tool helpers
// ---------------------------------------------------------------------------

function refusal(fields: Record<string, unknown>): Record<string, unknown> {
  return { ok: false, ...fields }
}

function usageRefusal(error: string, code: string, hint: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return refusal({ error, kind: "usage", code, hint, retryable: false, ...(extra ?? {}) })
}

function fromError(err: unknown): Record<string, unknown> {
  if (err instanceof DoriSdkError) {
    return refusal({
      error: err.message,
      kind: err.kind,
      code: err.code,
      hint: err.hint,
      retryable: err.retryable,
      ...(err.details !== undefined ? { details: err.details } : {}),
    })
  }
  return refusal({
    error: errorText(err),
    kind: "wrong_state",
    code: "dori_watchers_error",
    hint: "Check the arguments and the dori store state, then retry.",
    retryable: false,
  })
}

function strArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function parseLockHolderFile(lockPath: string): { present: boolean; holder: LoopLockHolder | null; corrupt: boolean } {
  if (!existsSync(lockPath)) return { present: false, holder: null, corrupt: false }
  const raw = readJsonSafe<unknown>(lockPath)
  if (!isRecord(raw)) return { present: true, holder: null, corrupt: true }
  const acquiredAt = finiteNonNegative(raw["acquiredAt"]) ?? finiteNonNegative(raw["at"] !== undefined ? Date.parse(String(raw["at"])) : undefined)
  if (acquiredAt === undefined) return { present: true, holder: null, corrupt: true }
  return {
    present: true,
    corrupt: false,
    holder: {
      pid: typeof raw["pid"] === "number" ? raw["pid"] : -1,
      hostname: typeof raw["hostname"] === "string" ? raw["hostname"] : "unknown",
      acquiredAt,
      token: typeof raw["token"] === "string" ? raw["token"] : "",
    },
  }
}

function lastRunSummary(runsDir: string): { summary: Record<string, unknown> | null; runCount: number } {
  let names: string[] = []
  try {
    names = readdirSync(runsDir).filter((name) => name.endsWith(".json")).sort()
  } catch {
    return { summary: null, runCount: 0 }
  }
  if (names.length === 0) return { summary: null, runCount: 0 }
  const newest = names[names.length - 1] ?? ""
  const raw = readJsonSafe<unknown>(join(runsDir, newest))
  if (!isRecord(raw)) return { summary: null, runCount: names.length }
  const stagesRaw = Array.isArray(raw["stages"]) ? raw["stages"] : []
  const stages = stagesRaw
    .filter(isRecord)
    .map((stage) => ({
      name: typeof stage["name"] === "string" ? stage["name"] : "unknown",
      status: typeof stage["status"] === "string" ? stage["status"] : "unknown",
    }))
  return {
    summary: {
      file: newest,
      startedAt: finiteNonNegative(raw["startedAt"]) ?? null,
      finishedAt: finiteNonNegative(raw["finishedAt"]) ?? null,
      stages,
      counts: isRecord(raw["counts"]) ? raw["counts"] : {},
      askDue: raw["askDue"] === true,
      pruned: finiteNonNegative(raw["pruned"]) ?? 0,
    },
    runCount: names.length,
  }
}

// ---------------------------------------------------------------------------
// Feature factory
// ---------------------------------------------------------------------------

export function createDoriWatchersFeature(deps: DoriWatchersDeps = {}): MicroFeature {
  const factoryNow = (): number => (deps.now ?? Date.now)()
  const ghRunnerOf = (): GhRunner => deps.ghRunner ?? defaultGhRunner

  const boundCanLaunch = (input: CanLaunchInput = {}, probes?: DoriWatchersProbes | null): GuardResult => {
    const effectiveProbes = probes === undefined ? deps.probes : probes
    return canLaunch(input, effectiveProbes, deps.thresholds)
  }

  return defineFeature({
    name: "dori-watchers",
    apiVersion: 1,
    provides: ["duty-loop", "hourly-loop", "backlog"],
    requires: ["lane-registry", "session-runtime"],
    claims: { tools: [...DORI_WATCHERS_TOOLS] },
    init(ctx: FeatureContext) {
      const canonicalDataDir = ctx.paths?.dataDir ?? deps.dataDir ?? ""
      // Generic dori prompt assets: injected overrides win, then the staged
      // assets/prompts/dori files (nudge/duty), then inline fallbacks. The
      // duty.md rules are the semantics this tick implements; nudge.md is
      // the inbox text template for waiting lanes.
      const loadedDoriPrompts = loadDoriPrompts(
        deps.promptsRoot !== undefined ? { assetsRoot: deps.promptsRoot } : {},
      )
      const nudgeTemplate = deps.prompts?.nudge ?? loadedDoriPrompts["nudge"]
      const dutyPromptPresent = (deps.prompts?.duty ?? loadedDoriPrompts["duty"]) !== undefined
      const defaults: Partial<DoriTickDeps> = {
        ...(canonicalDataDir !== "" ? { dataDir: canonicalDataDir } : {}),
        now: factoryNow,
        ...(deps.runtimePort !== undefined ? { runtimePort: deps.runtimePort } : {}),
        ...(deps.thresholds !== undefined ? { thresholds: deps.thresholds } : {}),
        ...(deps.ghRunner !== undefined ? { ghRunner: deps.ghRunner } : {}),
        ...(deps.hourlyPorts !== undefined ? { hourlyPorts: deps.hourlyPorts } : {}),
        ...(nudgeTemplate !== undefined ? { nudgeTemplate } : {}),
      }
      const serviceRuntime = (): unknown => ctx.services?.get(SESSION_RUNTIME_SERVICE_KEY)
      const withServiceRuntime = (tickDeps: DoriTickDeps): DoriTickDeps => ({
        ...tickDeps,
        runtimePort: tickDeps.runtimePort ?? deps.runtimePort ?? serviceRuntime(),
      })

      const boundDutyTick = async (tickDeps: DoriTickDeps = {}): Promise<DutyTickResult> =>
        runDutyTick(resolveTick(withServiceRuntime(tickDeps), defaults))
      const boundHourlyTick = async (tickDeps: DoriTickDeps = {}): Promise<HourlyTickResult> =>
        runHourlyTick(resolveTick(withServiceRuntime(tickDeps), defaults), tickDeps.ghRunner !== undefined || deps.ghRunner !== undefined)
      const boundFreshnessSweep = async (tickDeps: DoriTickDeps = {}): Promise<FreshnessSweepResult> =>
        runFreshnessSweep(resolveTick(withServiceRuntime(tickDeps), defaults))

      if (ctx.services !== undefined && typeof ctx.services.set === "function") {
        ctx.services.set(DORI_WATCHERS_GUARD_SERVICE_KEY, { canLaunch: boundCanLaunch })
        ctx.services.set(DORI_WATCHERS_CAN_LAUNCH_SERVICE_KEY, boundCanLaunch)
        ctx.services.set(DORI_WATCHERS_TICKS_SERVICE_KEY, {
          dutyTick: boundDutyTick,
          hourlyTick: boundHourlyTick,
          freshnessSweep: boundFreshnessSweep,
        })
      }

      const doriDir = (): string => doriDirOf(canonicalDataDir)
      const nowMs = (): number => factoryNow()

      const backlogAdd = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const title = strArg(args, "title")
        if (title === undefined) {
          return usageRefusal("title is required", "title_required", "Pass title as the non-empty backlog item title.")
        }
        if (args["body"] !== undefined && typeof args["body"] !== "string") {
          return usageRefusal("body must be a string when given", "body_invalid", "Pass body as text, or omit it.")
        }
        if (args["placement"] !== undefined && typeof args["placement"] !== "string") {
          return usageRefusal("placement must be a string when given", "placement_invalid", "Pass placement as a canonical placement name, or omit it.")
        }
        try {
          const item = addBacklog(
            doriDir(),
            {
              title,
              ...(typeof args["body"] === "string" ? { body: args["body"] } : {}),
              ...(typeof args["placement"] === "string" ? { placement: args["placement"] } : {}),
            },
            { now: nowMs() },
          )
          return { ok: true, item }
        } catch (err) {
          return fromError(err)
        }
      }

      const backlogList = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const statusArg = strArg(args, "status")
        if (statusArg !== undefined && !(BACKLOG_STATUSES as readonly string[]).includes(statusArg)) {
          return usageRefusal(
            `invalid backlog status "${statusArg}"`,
            "status_invalid",
            `Pass status as one of: ${BACKLOG_STATUSES.join(", ")}, or omit it.`,
          )
        }
        try {
          const placement = strArg(args, "placement")
          const result = listBacklog(doriDir(), {
            ...(placement !== undefined ? { placement } : {}),
            ...(statusArg !== undefined ? { status: statusArg as BacklogStatus } : {}),
            ...(args["needsPlacementOnly"] === true ? { needsPlacementOnly: true } : {}),
          })
          return {
            ok: true,
            items: result.items,
            needsPlacement: result.needsPlacement,
            corruptCount: result.corruptCount,
            counts: { items: result.items.length, needsPlacement: result.needsPlacement.length },
          }
        } catch (err) {
          return fromError(err)
        }
      }

      const backlogImport = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        let limit = sanitizeThresholds(deps.thresholds).pullLimit
        if (args["limit"] !== undefined) {
          const rawLimit = args["limit"]
          if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
            return usageRefusal("limit must be an integer between 1 and 100", "limit_invalid", "Pass limit as an integer from 1 to 100, or omit it for the default.")
          }
          limit = rawLimit
        }
        try {
          const outcome = await runGhBacklogImport({ doriDir: doriDir(), ghRunner: ghRunnerOf(), limit, nowMs: nowMs() })
          if (!outcome.ok) {
            return refusal({
              error: outcome.error ?? "gh backlog import failed",
              kind: "wrong_state",
              code: outcome.code ?? "gh_import_failed",
              hint:
                outcome.code === "gh_unavailable"
                  ? "Install the GitHub CLI (gh) so it is on PATH, authenticate it, then retry backlog_import."
                  : "Check gh authentication and repository access, then retry backlog_import.",
              retryable: outcome.code === "gh_unavailable",
              argv: outcome.argv,
            })
          }
          return {
            ok: true,
            added: outcome.added,
            skippedExisting: outcome.skippedExisting,
            needsPlacement: outcome.needsPlacement,
            counts: {
              added: outcome.added.length,
              skippedExisting: outcome.skippedExisting.length,
              needsPlacement: outcome.needsPlacement.length,
              skippedMalformed: outcome.skippedMalformed,
            },
            argv: outcome.argv,
          }
        } catch (err) {
          return fromError(err)
        }
      }

      const dutyStatus = async (): Promise<Record<string, unknown>> => {
        try {
          const dir = doriDir()
          const stopPath = stopFilePath(dir)
          const stopPresent = existsSync(stopPath)
          const stopRaw = stopPresent ? readJsonSafe<unknown>(stopPath) : undefined
          const lastTickRaw = readJsonSafe<unknown>(lastDutyTickPath(dir))
          const { lanes, corruptCount } = listLanes(dir)
          const lanesByStatus: Record<string, number> = {}
          for (const lane of lanes) lanesByStatus[lane.status] = (lanesByStatus[lane.status] ?? 0) + 1
          return {
            ok: true,
            stopFilePresent: stopPresent,
            stopFile: isRecord(stopRaw)
              ? {
                  reason: typeof stopRaw["reason"] === "string" ? stopRaw["reason"] : "",
                  at: finiteNonNegative(stopRaw["at"]) ?? null,
                }
              : null,
            lastTick: isRecord(lastTickRaw) ? lastTickRaw : null,
            lanesByStatus,
            laneCount: lanes.length,
            corruptCount,
            prompts: {
              dutyLoaded: dutyPromptPresent,
              nudgeLoaded: nudgeTemplate !== undefined,
            },
          }
        } catch (err) {
          return fromError(err)
        }
      }

      const dutyStop = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const reason = strArg(args, "reason") ?? "stopped via duty_stop"
        try {
          const at = nowMs()
          atomicWriteJson(stopFilePath(doriDir()), { reason, at })
          return { ok: true, stopFilePresent: true, stop: { reason, at } }
        } catch (err) {
          return fromError(err)
        }
      }

      const dutyResume = async (): Promise<Record<string, unknown>> => {
        try {
          const path = stopFilePath(doriDir())
          const removed = existsSync(path)
          rmSync(path, { force: true })
          return { ok: true, stopFilePresent: false, removed }
        } catch (err) {
          return fromError(err)
        }
      }

      const loopStatus = async (): Promise<Record<string, unknown>> => {
        try {
          const dir = doriDir()
          const lock = parseLockHolderFile(loopLockPath(dir))
          const { summary, runCount } = lastRunSummary(loopRunsDir(dir))
          return {
            ok: true,
            lock: { present: lock.present, holder: lock.holder, corrupt: lock.corrupt },
            lastRun: summary,
            runCount,
          }
        } catch (err) {
          return fromError(err)
        }
      }

      const tools: Record<string, V1ToolDefinition> = {
        backlog_add: {
          description:
            "Add a backlog item to the dori backlog store (candidate status, manual source). Placement is canonicalized by the store: a missing or non-canonical placement stores as none and the item lands in the needsPlacement bucket.",
          args: {
            type: "object",
            properties: {
              title: { type: "string" },
              body: { type: "string" },
              placement: { type: "string" },
            },
            required: ["title"],
          },
          execute: async (args) => backlogAdd(args),
        },
        backlog_list: {
          description:
            "List backlog items with optional placement, status, and needsPlacementOnly filters. The result carries the filtered items, the needsPlacement bucket, and the corrupt record count.",
          args: {
            type: "object",
            properties: {
              placement: { type: "string" },
              status: { type: "string", enum: [...BACKLOG_STATUSES] },
              needsPlacementOnly: { type: "boolean" },
            },
          },
          execute: async (args) => backlogList(args),
        },
        backlog_import: {
          description:
            "Import GitHub issues into the backlog by running gh issue list --json number,title,body --limit N as argv (no shell), deduped by issue number. Issues whose Placement line is missing or non-canonical land in needsPlacement. Refuses naming gh when the binary is unavailable.",
          args: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 } } },
          execute: async (args) => backlogImport(args),
        },
        duty_status: {
          description:
            "Report duty state: whether the kill-switch stop file is present (with its reason and time), the last recorded duty tick summary, and lane counts by status read from the lane store.",
          args: { type: "object", properties: {} },
          execute: async () => dutyStatus(),
        },
        duty_stop: {
          description:
            "Write the duty kill-switch stop file so the next duty tick does nothing but report stopped. Only duty_resume (a human action) clears it.",
          args: { type: "object", properties: { reason: { type: "string" } } },
          execute: async (args) => dutyStop(args),
        },
        duty_resume: {
          description: "Remove the duty kill-switch stop file so duty ticks run again. Reports whether a stop file was present.",
          args: { type: "object", properties: {} },
          execute: async () => dutyResume(),
        },
        loop_status: {
          description:
            "Report hourly loop state: the loop lock holder read tolerantly from loop/lock.json, a summary of the newest run record, and the run record count.",
          args: { type: "object", properties: {} },
          execute: async () => loopStatus(),
        },
      }

      return { tools }
    },
  })
}

export const doriWatchers = createDoriWatchersFeature()
