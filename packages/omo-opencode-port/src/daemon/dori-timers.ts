// Daemon-owned dori timers (DORI-COMPAT-PLAN 2.6 daemon placement row,
// 3.4 W3b daemon part, 6 R7 single-writer, 7 W3b exit). Timers live ONLY
// here in the companion daemon: the dori-watchers plugin feature registers
// tick functions in services ("dori-watchers.ticks") and never schedules
// anything. This module accepts those tick functions structurally, so the
// daemon does not import the plugin feature graph at runtime.
//
// DORI ROOT DERIVATION (must match what the plugin uses):
//   kernel/paths.ts resolveKernelPaths defaults the canonical plugin
//   dataDir to join(agentDir, "opencode-port"), and the dori-watchers ticks
//   derive the store root as join(dataDir, "dori"). The daemon mirrors that
//   exactly with this precedence:
//     1. explicit doriRoot wins for every daemon file (inbox, locks, stop)
//     2. else dataDir gives join(dataDir, "dori")
//     3. else agentDir gives a dataDir from resolvePortDataDir when env
//        or home is threaded, else join(agentDir, "opencode-port")
//   The canonical dataDir handed to tick deps is: explicit dataDir if
//   given, else the derived dataDir above when agentDir is given,
//   else dirname(doriRoot). Tests inject agentDir/dataDir/doriRoot so no
//   real agent dir is touched.
//
// TWO LOCK LAYERS (why there is no double-lock deadlock):
//   1. Process layer, this file: <doriRoot>/loop.lock via acquireLoopLock,
//      held for the whole daemon lifetime. One daemon timers instance per
//      dori root; a second starter throws a busy DoriSdkError naming the
//      holder (plan R7: loop-lock files decide the single instance).
//   2. Per-tick layer, inside dutyTick/hourlyTick themselves:
//      <doriRoot>/loop/lock.json taken and released within each tick.
//   Distinct paths, so holding layer 1 never blocks layer 2.
//
// KILL SWITCH: each duty interval fire (and each manual tickNow duty half)
// first checks <doriRoot>/duty/stop.json. When it exists the duty tick is
// skipped entirely without calling the watcher tick (counted as
// skippedStopped). dutyTick checks the same file internally; the daemon
// check is a cheap double-check that also covers watchers which do not.
// The stop file gates duty only: hourlyTick does not consult it in
// dori-watchers, and this daemon mirrors that (hourly has its own per-tick
// lock and run records; duty_stop is the duty kill switch).
//
// FAILURE POSTURE: a throwing tick is caught, reported through onError and
// recorded in status().ticks.lastError, and the loop continues on the next
// interval fire. A tick still in flight when its interval fires again is
// skipped and counted (skippedOverlap); ticks never overlap themselves.

import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  acquireLoopLock,
  DoriSdkError,
  readJsonSafe,
  type LoopLock,
  type LoopLockHolder,
} from "../kernel/dori-helpers.ts"
import { enqueueInbox, validateInboxRef, type EnqueueInboxInput } from "../features/dori-lane-store.ts"
import { resolvePortDataDir } from "../kernel/paths.ts"
import { loadRegistry } from "./registry.ts"

export const DORI_DUTY_INTERVAL_MS = 60_000
export const DORI_HOURLY_INTERVAL_MS = 3_600_000
export const DORI_DAEMON_LOCK_STALE_MS = 5 * 60_000

// ---------------------------------------------------------------------------
// Structural watcher tick contract (mirrors dori-watchers exports exactly;
// the daemon imports no feature module for ticks)
// ---------------------------------------------------------------------------

export interface DoriDaemonTickDeps {
  /** Canonical plugin dataDir. Real ticks derive join(dataDir, "dori"). */
  dataDir: string
  /** Epoch milliseconds for this tick. */
  now: number
}

export interface DoriDaemonDutyResult {
  stopped: boolean
  skipped: boolean
  lockedBy?: LoopLockHolder
  at: number
  actions: readonly unknown[]
  flushed: ReadonlyArray<{ ref: string; count: number; entryIds: string[] }>
  nudged: readonly string[]
  escalated: readonly string[]
  stuck: readonly string[]
  lost: readonly string[]
}

export interface DoriDaemonHourlyResult {
  skipped: boolean
  lockedBy?: LoopLockHolder
  startedAt: number
  finishedAt: number
  runPath?: string
  record?: unknown
  stages: readonly unknown[]
  counts: Readonly<Record<string, number>>
  pruned: number
  askDue: boolean
  askDueItems: readonly string[]
}

export interface DoriDaemonFreshnessResult {
  stale: readonly string[]
  details: readonly unknown[]
  probesAvailable: boolean
  at: number
}

export interface DoriDaemonWatchers {
  dutyTick(deps: DoriDaemonTickDeps): Promise<DoriDaemonDutyResult>
  hourlyTick(deps: DoriDaemonTickDeps): Promise<DoriDaemonHourlyResult>
  freshnessSweep?(deps: DoriDaemonTickDeps): Promise<DoriDaemonFreshnessResult>
}

// ---------------------------------------------------------------------------
// Scheduler injection (defaults are the global timers; tests inject fakes)
// ---------------------------------------------------------------------------

export type DoriSetIntervalFn = (callback: () => void, ms: number) => unknown
export type DoriClearIntervalFn = (handle: unknown) => void

export type DoriTimerTickName = "duty" | "hourly" | "freshness"

export interface DoriTimerErrorInfo {
  tick: DoriTimerTickName
  at: number
}

export interface StartDoriTimersDeps {
  /** Canonical agent dir (daemon registry precedent). Lowest precedence. */
  agentDir?: string
  /** Canonical plugin dataDir (resolved by resolvePortDataDir by default). */
  dataDir?: string
  /** Dori store root directly. Highest precedence for daemon files. */
  doriRoot?: string
  /** Threaded env for dataDir derivation when only agentDir is given. */
  env?: NodeJS.ProcessEnv
  /** Threaded home for dataDir derivation when only agentDir is given. */
  home?: string
  /** Structural tick functions, e.g. the "dori-watchers.ticks" service. */
  watchers: DoriDaemonWatchers
  dutyIntervalMs?: number
  hourlyIntervalMs?: number
  /** Separate freshness interval. Null or omitted (the default) means off. */
  freshnessIntervalMs?: number | null
  /** Stale takeover window for the daemon process lock. Default 5 minutes. */
  lockStaleMs?: number
  setIntervalFn?: DoriSetIntervalFn
  clearIntervalFn?: DoriClearIntervalFn
  now?: () => number
  onError?: (error: unknown, info: DoriTimerErrorInfo) => void
}

export interface DoriTimersTicksStatus {
  duty: number
  hourly: number
  freshness: number
  skippedStopped: number
  skippedOverlap: number
  lastError?: string
  lastErrorAt?: number
  lastDutyAt?: number
  lastHourlyAt?: number
  lastFreshnessAt?: number
}

export interface DoriTimersStatus {
  running: boolean
  pid: number
  startedAt: number
  lockPath: string
  doriRoot: string
  dataDir: string
  dutyStopPresent: boolean
  ticks: DoriTimersTicksStatus
}

export interface DoriTickNowResult {
  duty?: DoriDaemonDutyResult
  hourly?: DoriDaemonHourlyResult
  freshness?: DoriDaemonFreshnessResult
}

export interface DoriTimersHandle {
  stop(): void
  tickNow(): Promise<DoriTickNowResult>
  status(): DoriTimersStatus
  /** Canonical plugin dataDir passed to tick deps. */
  dataDir: string
  /** Dori store root (join(dataDir, "dori") under the canonical layout). */
  doriRoot: string
  /** Process-level daemon lock path (<doriRoot>/loop.lock). */
  lockPath: string
}

// ---------------------------------------------------------------------------
// Path derivation (shared by timers and routes; integrator wiring uses it)
// ---------------------------------------------------------------------------

export interface DoriRootInput {
  agentDir?: string
  dataDir?: string
  doriRoot?: string
  /** Threaded env for the agentDir only derivation via resolvePortDataDir. */
  env?: NodeJS.ProcessEnv
  /** Threaded home for the agentDir only derivation via resolvePortDataDir. */
  home?: string
}

export interface ResolvedDoriRoot {
  doriRoot: string
  /** Canonical plugin dataDir for tick deps. */
  dataDir: string
  /** Agent dir when supplied, or derived from a canonical dataDir. */
  agentDir?: string
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

function usageError(message: string, hint: string): DoriSdkError {
  return new DoriSdkError("usage", message, { hint })
}

/**
 * Derives the dori store root and canonical dataDir. Precedence:
 * doriRoot, then dataDir (root is join(dataDir, "dori")), then agentDir.
 * The agentDir only branch derives through resolvePortDataDir when env or
 * home is threaded (agent dir trio env keeps join(agentDir, "opencode-port"),
 * unset trio uses the XDG data root). An agentDir given with no threaded
 * env or home keeps join(agentDir, "opencode-port") so direct callers with
 * an explicit tmp agent dir stay hermetic.
 * Throws a usage DoriSdkError when none of the three is a non-empty string.
 */
export function resolveDoriRoot(input: DoriRootInput): ResolvedDoriRoot {
  const agentDir = nonEmptyString(input.agentDir)
  const dataDir = nonEmptyString(input.dataDir)
  const doriRoot = nonEmptyString(input.doriRoot)
  if (agentDir === undefined && dataDir === undefined && doriRoot === undefined) {
    throw usageError(
      "dori timers require agentDir, dataDir, or doriRoot",
      "Pass one of agentDir, dataDir (canonical plugin dataDir), or doriRoot (dori store root).",
    )
  }
  if (doriRoot !== undefined) {
    return {
      doriRoot,
      dataDir: dataDir ?? dirname(doriRoot),
      ...(agentDir !== undefined ? { agentDir } : dataDir !== undefined ? { agentDir: dirname(dataDir) } : {}),
    }
  }
  if (dataDir !== undefined) {
    return {
      doriRoot: join(dataDir, "dori"),
      dataDir,
      ...(agentDir !== undefined ? { agentDir } : { agentDir: dirname(dataDir) }),
    }
  }
  // agentDir is defined here by the guard above.
  const envThreaded = input.env !== undefined || input.home !== undefined
  const canonicalDataDir = envThreaded
    ? resolvePortDataDir({ env: input.env ?? process.env, home: input.home, agentDir })
    : join(agentDir ?? "", "opencode-port")
  return {
    doriRoot: join(canonicalDataDir, "dori"),
    dataDir: canonicalDataDir,
    agentDir: agentDir ?? "",
  }
}

/** Process-level daemon lock: <doriRoot>/loop.lock (held for daemon life). */
export function doriDaemonLockPath(doriRoot: string): string {
  return join(doriRoot, "loop.lock")
}

/** Duty kill-switch stop file: <doriRoot>/duty/stop.json. */
export function doriDutyStopPath(doriRoot: string): string {
  return join(doriRoot, "duty", "stop.json")
}

/** Per-tick loop lock used inside the ticks: <doriRoot>/loop/lock.json. */
export function doriLoopLockPath(doriRoot: string): string {
  return join(doriRoot, "loop", "lock.json")
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const oneLine = raw.replace(/\s+/g, " ").trim().slice(0, 200)
  return oneLine === "" ? "internal error" : oneLine
}

function positiveInterval(value: number | undefined, fallback: number, field: string): number {
  const resolved = value ?? fallback
  if (typeof resolved !== "number" || !Number.isFinite(resolved) || resolved <= 0) {
    throw usageError(`${field} must be a finite number > 0`, `Pass ${field} as a positive millisecond interval.`)
  }
  return resolved
}

// ---------------------------------------------------------------------------
// startDoriTimers
// ---------------------------------------------------------------------------

/**
 * Starts the daemon dori timers. Acquires the process-level loop lock at
 * <doriRoot>/loop.lock first; contention throws the busy DoriSdkError from
 * acquireLoopLock naming the holder, and no interval is scheduled. stop()
 * clears every interval and releases the lock (token-checked by the
 * kernel lock release, so a taken-over lock is never deleted by us).
 */
export function startDoriTimers(deps: StartDoriTimersDeps): DoriTimersHandle {
  if (deps === null || typeof deps !== "object" || Array.isArray(deps)) {
    throw usageError("startDoriTimers requires a deps object", "Pass { agentDir or dataDir or doriRoot, watchers }.")
  }
  const resolved = resolveDoriRoot(deps)
  const watchers = deps.watchers
  if (
    watchers === null ||
    typeof watchers !== "object" ||
    typeof watchers.dutyTick !== "function" ||
    typeof watchers.hourlyTick !== "function"
  ) {
    throw usageError(
      "startDoriTimers requires watchers.dutyTick and watchers.hourlyTick functions",
      "Pass the structural ticks from the dori-watchers.ticks service.",
    )
  }
  const dutyIntervalMs = positiveInterval(deps.dutyIntervalMs, DORI_DUTY_INTERVAL_MS, "dutyIntervalMs")
  const hourlyIntervalMs = positiveInterval(deps.hourlyIntervalMs, DORI_HOURLY_INTERVAL_MS, "hourlyIntervalMs")
  const freshnessIntervalMs =
    deps.freshnessIntervalMs === null || deps.freshnessIntervalMs === undefined
      ? null
      : positiveInterval(deps.freshnessIntervalMs, DORI_HOURLY_INTERVAL_MS, "freshnessIntervalMs")
  if (freshnessIntervalMs !== null && typeof watchers.freshnessSweep !== "function") {
    throw usageError(
      "freshnessIntervalMs requires a watchers.freshnessSweep function",
      "Pass a freshnessSweep tick or omit freshnessIntervalMs.",
    )
  }
  const lockStaleMs = deps.lockStaleMs ?? DORI_DAEMON_LOCK_STALE_MS
  if (typeof lockStaleMs !== "number" || !Number.isFinite(lockStaleMs) || lockStaleMs < 0) {
    throw usageError("lockStaleMs must be a finite number >= 0", "Pass lockStaleMs as a non-negative millisecond window.")
  }
  if (deps.setIntervalFn !== undefined && typeof deps.setIntervalFn !== "function") {
    throw usageError("setIntervalFn must be a function", "Pass a scheduler function or omit it for the global setInterval.")
  }
  if (deps.clearIntervalFn !== undefined && typeof deps.clearIntervalFn !== "function") {
    throw usageError("clearIntervalFn must be a function", "Pass a scheduler function or omit it for the global clearInterval.")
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
  const setIntervalFn: DoriSetIntervalFn = deps.setIntervalFn ?? ((callback, ms) => setInterval(callback, ms))
  const clearIntervalFn: DoriClearIntervalFn =
    deps.clearIntervalFn ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>))
  const onError = deps.onError

  const lockPath = doriDaemonLockPath(resolved.doriRoot)
  const stopPath = doriDutyStopPath(resolved.doriRoot)
  // Process-level single-writer guard. Throws busy naming the holder when
  // another daemon timers instance already owns this dori root.
  const lock: LoopLock = acquireLoopLock(lockPath, { staleMs: lockStaleMs, now: readNow })
  const startedAt = lock.holder.acquiredAt

  let running = true
  let dutyInFlight = false
  let hourlyInFlight = false
  let freshnessInFlight = false
  const ticks: DoriTimersTicksStatus = {
    duty: 0,
    hourly: 0,
    freshness: 0,
    skippedStopped: 0,
    skippedOverlap: 0,
  }
  const intervalHandles: unknown[] = []

  const recordError = (tick: DoriTimerTickName, error: unknown): void => {
    const at = readNow()
    ticks.lastError = errorMessage(error)
    ticks.lastErrorAt = at
    if (onError !== undefined) {
      try {
        onError(error, { tick, at })
      } catch {
        // Error reporting must never crash the timer loop.
      }
    }
  }

  const runDuty = async (): Promise<DoriDaemonDutyResult | undefined> => {
    if (!running) return undefined
    if (dutyInFlight) {
      ticks.skippedOverlap += 1
      return undefined
    }
    if (existsSync(stopPath)) {
      ticks.skippedStopped += 1
      return undefined
    }
    dutyInFlight = true
    const at = readNow()
    try {
      const result = await watchers.dutyTick({ dataDir: resolved.dataDir, now: at })
      ticks.duty += 1
      ticks.lastDutyAt = at
      if (result.stopped === true) ticks.skippedStopped += 1
      return result
    } catch (error) {
      recordError("duty", error)
      return undefined
    } finally {
      dutyInFlight = false
    }
  }

  const runHourly = async (): Promise<DoriDaemonHourlyResult | undefined> => {
    if (!running) return undefined
    if (hourlyInFlight) {
      ticks.skippedOverlap += 1
      return undefined
    }
    hourlyInFlight = true
    const at = readNow()
    try {
      const result = await watchers.hourlyTick({ dataDir: resolved.dataDir, now: at })
      ticks.hourly += 1
      ticks.lastHourlyAt = at
      return result
    } catch (error) {
      recordError("hourly", error)
      return undefined
    } finally {
      hourlyInFlight = false
    }
  }

  const runFreshness = async (): Promise<DoriDaemonFreshnessResult | undefined> => {
    if (!running) return undefined
    if (freshnessInFlight) {
      ticks.skippedOverlap += 1
      return undefined
    }
    const sweep = watchers.freshnessSweep
    if (sweep === undefined) return undefined
    freshnessInFlight = true
    const at = readNow()
    try {
      const result = await sweep({ dataDir: resolved.dataDir, now: at })
      ticks.freshness += 1
      ticks.lastFreshnessAt = at
      return result
    } catch (error) {
      recordError("freshness", error)
      return undefined
    } finally {
      freshnessInFlight = false
    }
  }

  const handle: DoriTimersHandle = {
    dataDir: resolved.dataDir,
    doriRoot: resolved.doriRoot,
    lockPath,
    stop(): void {
      if (!running) return
      running = false
      for (const intervalHandle of intervalHandles.splice(0)) {
        try {
          clearIntervalFn(intervalHandle)
        } catch {
          // Clearing is best effort; releasing the lock below still runs.
        }
      }
      lock.release()
    },
    async tickNow(): Promise<DoriTickNowResult> {
      const out: DoriTickNowResult = {}
      if (!running) return out
      const duty = await runDuty()
      if (duty !== undefined) out.duty = duty
      const hourly = await runHourly()
      if (hourly !== undefined) out.hourly = hourly
      if (freshnessIntervalMs !== null) {
        const freshness = await runFreshness()
        if (freshness !== undefined) out.freshness = freshness
      }
      return out
    },
    status(): DoriTimersStatus {
      return {
        running,
        pid: process.pid,
        startedAt,
        lockPath,
        doriRoot: resolved.doriRoot,
        dataDir: resolved.dataDir,
        dutyStopPresent: existsSync(stopPath),
        ticks: { ...ticks },
      }
    },
  }

  intervalHandles.push(
    setIntervalFn(() => {
      void runDuty()
    }, dutyIntervalMs),
  )
  intervalHandles.push(
    setIntervalFn(() => {
      void runHourly()
    }, hourlyIntervalMs),
  )
  if (freshnessIntervalMs !== null) {
    intervalHandles.push(
      setIntervalFn(() => {
        void runFreshness()
      }, freshnessIntervalMs),
    )
  }

  return handle
}

// ---------------------------------------------------------------------------
// Daemon routes (integrator wires these into src/daemon/server.ts, which
// keeps its loopback guards and 1 MB body cap; undefined means not my
// route and the caller falls through)
// ---------------------------------------------------------------------------

export type DoriTimersStatusSource =
  | DoriTimersStatus
  | (() => DoriTimersStatus)
  | { status(): DoriTimersStatus }
  | { running: boolean }

export interface DoriDaemonRouteContext {
  agentDir?: string
  dataDir?: string
  doriRoot?: string
  /** Threaded env for the agentDir only derivation via resolvePortDataDir. */
  env?: NodeJS.ProcessEnv
  /** Threaded home for the agentDir only derivation via resolvePortDataDir. */
  home?: string
  /** Live timers status, a status() function, or a handle with status(). */
  timersStatus?: DoriTimersStatusSource
  /** Alias for timersStatus. */
  timers?: DoriTimersStatusSource
  /** Accepted for integrator symmetry; routes do not call ticks directly. */
  watchers?: DoriDaemonWatchers
  /** POST body when the caller does not pass the body argument. */
  body?: unknown
  /** Doriface-host presence when a future probe wires it in. Default false. */
  hostBinaryPresent?: boolean
  now?: () => number
}

export interface DoriDaemonRouteResult {
  status: number
  body: unknown
}

const KNOWN_DORI_PATHS = new Set(["/dori/status", "/dori/inbox", "/mesh/status"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function normalizeRoutePath(path: string): string {
  const withoutQuery = (typeof path === "string" ? path : "").split("?")[0] ?? ""
  return withoutQuery.length > 1 && withoutQuery.endsWith("/") ? withoutQuery.slice(0, -1) : withoutQuery
}

function methodNotAllowed(): DoriDaemonRouteResult {
  return { status: 405, body: { error: "method not allowed" } }
}

function badRequest(message: string): DoriDaemonRouteResult {
  return { status: 400, body: { error: message } }
}

function resolveTimersStatusValue(ctx: DoriDaemonRouteContext): unknown {
  const source = ctx.timersStatus ?? ctx.timers
  if (source === undefined) return { running: false }
  if (typeof source === "function") return source()
  if (typeof source === "object" && source !== null && "status" in source && typeof source.status === "function") {
    return source.status()
  }
  return source
}

function timersRunning(ctx: DoriDaemonRouteContext): boolean {
  const value = resolveTimersStatusValue(ctx)
  return isRecord(value) && value["running"] === true
}

/** Tolerant read of the per-tick loop lock holder; corrupt or absent gives null. */
function readLoopLockHolderTolerant(path: string): LoopLockHolder | null {
  const raw = readJsonSafe<unknown>(path)
  if (!isRecord(raw)) return null
  let acquiredAt: number | undefined
  if (typeof raw["acquiredAt"] === "number" && Number.isFinite(raw["acquiredAt"]) && raw["acquiredAt"] >= 0) {
    acquiredAt = raw["acquiredAt"]
  } else if (typeof raw["at"] === "string") {
    const parsed = Date.parse(raw["at"])
    acquiredAt = Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
  }
  if (acquiredAt === undefined) return null
  return {
    pid: typeof raw["pid"] === "number" && Number.isFinite(raw["pid"]) ? raw["pid"] : -1,
    hostname: typeof raw["hostname"] === "string" && raw["hostname"] !== "" ? raw["hostname"] : "unknown",
    acquiredAt,
    token: typeof raw["token"] === "string" ? raw["token"] : "",
  }
}

function handleDoriStatus(ctx: DoriDaemonRouteContext): DoriDaemonRouteResult {
  const resolved = resolveDoriRoot(ctx)
  const running = timersRunning(ctx)
  return {
    status: 200,
    body: {
      ok: true,
      daemonPresent: true,
      timers: resolveTimersStatusValue(ctx),
      dutyStopPresent: existsSync(doriDutyStopPath(resolved.doriRoot)),
      lockHolder: readLoopLockHolderTolerant(doriLoopLockPath(resolved.doriRoot)),
      loops: { dutyArmed: running, hourlyArmed: running },
      doriRoot: resolved.doriRoot,
      lockPath: doriDaemonLockPath(resolved.doriRoot),
    },
  }
}

function handleDoriInbox(ctx: DoriDaemonRouteContext, bodyArg: unknown): DoriDaemonRouteResult {
  const resolved = resolveDoriRoot(ctx)
  const body = bodyArg !== undefined ? bodyArg : ctx.body
  if (!isRecord(body)) return badRequest("body must be an object with ref and text")
  let ref: string
  try {
    ref = validateInboxRef(body["ref"])
  } catch (error) {
    return badRequest(errorMessage(error))
  }
  const text = body["text"]
  if (typeof text !== "string" || text.trim() === "") {
    return badRequest("text must be a non-empty string")
  }
  const from = body["from"]
  if (from !== undefined && typeof from !== "string") {
    return badRequest("from must be a string when given")
  }
  const now = ctx.now !== undefined ? ctx.now() : undefined
  const entryInput: EnqueueInboxInput = {
    text,
    ...(typeof from === "string" ? { from } : {}),
    ...(now !== undefined ? { at: now } : {}),
  }
  try {
    const entry = enqueueInbox(resolved.doriRoot, ref, entryInput, now !== undefined ? { now } : undefined)
    return { status: 201, body: { id: entry.id, ref: entry.ref } }
  } catch (error) {
    if (error instanceof DoriSdkError && error.kind === "usage") return badRequest(error.message)
    return { status: 500, body: { error: errorMessage(error) } }
  }
}

function handleMeshStatus(ctx: DoriDaemonRouteContext): DoriDaemonRouteResult {
  const agentDir = nonEmptyString(ctx.agentDir) ?? (nonEmptyString(ctx.dataDir) !== undefined ? dirname(ctx.dataDir ?? "") : undefined)
  let devices = 0
  let registryError: string | undefined
  if (agentDir !== undefined) {
    try {
      devices = loadRegistry(agentDir).length
    } catch (error) {
      registryError = errorMessage(error)
    }
  }
  const hostBinaryPresent = ctx.hostBinaryPresent === true
  const degraded = registryError !== undefined || !hostBinaryPresent || agentDir === undefined
  const notes: string[] = [
    "minimal daemon mesh status: device count from the daemon registry only",
    "full mesh status stays with the mesh_status plugin tool",
  ]
  if (!hostBinaryPresent) notes.push("doriface-host presence is not probed by this route")
  if (registryError !== undefined) notes.push(`registry unreadable: ${registryError}`)
  if (agentDir === undefined) notes.push("no agentDir or dataDir supplied by the route context")
  return {
    status: 200,
    body: {
      ok: true,
      // Numeric registry count, per the lane spec shorthand for this route.
      present: devices,
      devices,
      hostBinaryPresent,
      degraded,
      note: notes.join("; "),
    },
  }
}

/**
 * Handles the dori daemon routes. Returns undefined for any path this
 * module does not own so the integrator can fall through to the existing
 * daemon routes. Known paths with the wrong method give the server.ts
 * 405 shape { error: "method not allowed" }.
 *
 * Routes:
 *   GET  /dori/status  timersArmed/lock holder/duty stop snapshot
 *   POST /dori/inbox   body { ref, text, from? } (fourth argument, or
 *                      ctx.body); raw body size is the caller's 1 MB cap
 *   GET  /mesh/status  minimal registry-count mesh snapshot (see body)
 *
 * Signature: handleDoriDaemonRoute(path, method, ctx, body?)
 * Integrator wiring in server.ts handleRequest, after the 1 MB cap and
 * JSON parse for POST /dori/inbox:
 *   const routed = handleDoriDaemonRoute(path, method, { agentDir, timers, watchers }, parsedBody)
 *   if (routed !== undefined) return jsonResponse(routed.body, routed.status)
 */
export function handleDoriDaemonRoute(
  path: string,
  method: string,
  ctx: DoriDaemonRouteContext,
  body?: unknown,
): DoriDaemonRouteResult | undefined {
  const normalizedPath = normalizeRoutePath(path)
  if (!KNOWN_DORI_PATHS.has(normalizedPath)) return undefined
  const normalizedMethod = typeof method === "string" ? method.toUpperCase() : ""
  try {
    if (normalizedPath === "/dori/status") {
      if (normalizedMethod !== "GET") return methodNotAllowed()
      return handleDoriStatus(ctx)
    }
    if (normalizedPath === "/dori/inbox") {
      if (normalizedMethod !== "POST") return methodNotAllowed()
      return handleDoriInbox(ctx, body)
    }
    // normalizedPath === "/mesh/status"
    if (normalizedMethod !== "GET") return methodNotAllowed()
    return handleMeshStatus(ctx)
  } catch (error) {
    if (error instanceof DoriSdkError && error.kind === "usage") return badRequest(error.message)
    return { status: 500, body: { error: errorMessage(error) } }
  }
}
