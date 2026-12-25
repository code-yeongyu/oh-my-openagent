// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` cron/jobs.py (store, parse_schedule,
// parse_duration, compute_next_run, create_job/update_job/pause_job/
// resume_job, claim_job_for_fire), cron/jobs_time.py (timezone pin,
// grace_minutes, jitter_seconds knobs), cron/jobs_invariants.py (mode
// invariants at both doors), cron/job_definition.py (authored vs
// scheduler-owned field split), cron/prompt_scan.py + cron/
// lifecycle_guard.py (creation safety gates), cron/occurrences.py
// (pending_slot stamp, spread offset), cron/constants.py (fire-claim
// TTL 300s, skew 60s). W7 rows H408-H491 (S4-J01..J10) + cron halves of
// S4-S/E/N. Persistence is the Hermes shape: one JSON store per profile
// home at <home>/cron/jobs.json, atomic 0600 writes, a directory lock at
// <home>/cron/.jobs.lockdir with stale-host steal. No timers live here:
// every clock is injected (nowMs parameters and deps).

import { createHash, randomBytes } from "node:crypto"
import {
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { scanForThreats } from "./hermes-memory-layers.ts"

// ---------------------------------------------------------------------------
// Constants (cron/jobs.py, cron/constants.py, cron/jobs_time.py)
// ---------------------------------------------------------------------------

export const HERMES_CRON_TICK_SECONDS = 60
export const HERMES_CRON_ONESHOT_GRACE_SECONDS = 120
export const HERMES_CRON_MIN_GRACE_SECONDS = 120
export const HERMES_CRON_MAX_GRACE_SECONDS = 7200
export const HERMES_CRON_FIRE_CLAIM_TTL_SECONDS = 300
export const HERMES_CRON_FIRE_CLAIM_SKEW_SECONDS = 60
export const HERMES_CRON_LATE_TOLERANCE_SECONDS = 300
export const HERMES_CRON_MAX_JITTER_SECONDS = 3600
export const HERMES_CRON_MAX_GRACE_MINUTES = 24 * 60
export const HERMES_CRON_MAX_COUNTED_SLOTS = 1000
export const HERMES_CRON_LOCK_STALE_MS = 30_000
export const HERMES_CRON_NOT_RUNNABLE_ERROR = "Job is paused/disabled; resume it before running."

const DURATION_MULTIPLIERS: Record<string, number> = {
  m: 1, h: 60, d: 1440,
}
const WEEKDAY_TO_CRON_DOW: Record<string, string> = {
  sunday: "0", sun: "0", monday: "1", mon: "1", tuesday: "2", tue: "2",
  wednesday: "3", wed: "3", thursday: "4", thu: "4", friday: "5", fri: "5",
  saturday: "6", sat: "6",
}
const DAYSPEC_TO_CRON_DOW: Record<string, string> = {
  day: "*", daily: "*", everyday: "*", weekday: "1-5", weekdays: "1-5", weekend: "0,6", weekends: "0,6",
}
const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}
const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
}

// ---------------------------------------------------------------------------
// Result + record types (J08 two-layer split)
// ---------------------------------------------------------------------------

export type HermesCronResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; error: string; missingDep?: string; matches?: string[] }

function fail<T>(code: string, error: string, extra?: { missingDep?: string; matches?: string[] }): HermesCronResult<T> {
  return {
    ok: false,
    code,
    error: `${code}: ${error}`,
    ...(extra?.missingDep !== undefined ? { missingDep: extra.missingDep } : {}),
    ...(extra?.matches !== undefined ? { matches: extra.matches } : {}),
  }
}
function succeed<T>(value: T): HermesCronResult<T> {
  return { ok: true, value }
}

export type HermesCronSchedule =
  | { kind: "once"; run_at: string; display: string }
  | { kind: "interval"; minutes: number; display: string }
  | { kind: "cron"; expr: string; display: string }

export interface HermesCronOrigin {
  platform?: string
  chat_id?: string
  thread_id?: string
  [key: string]: unknown
}

/** Authored definition layer (job_definition.JOB_DEFINITION_FIELDS, 26 fields). */
export interface HermesCronJobDefinition {
  name?: string
  prompt?: string
  skills?: string[]
  skill?: string | null
  model?: string | null
  provider?: string | null
  base_url?: string | null
  script?: string | null
  no_agent?: boolean
  monitor_script?: string | null
  monitor_url?: string | null
  context_from?: string[] | null
  schedule?: HermesCronSchedule | string
  schedule_display?: string
  deliver?: string
  origin?: HermesCronOrigin | null
  enabled_toolsets?: string[] | null
  workdir?: string | null
  attach_to_session?: boolean | null
  reasoning_effort?: string | null
  failure_deliver?: string | null
  timezone?: string | null
  grace_minutes?: number | null
  jitter_seconds?: number | null
  catch_up?: boolean | null
  wrap_response?: boolean | null
  interpreter?: string | null
}

export const HERMES_CRON_JOB_DEFINITION_FIELDS = [
  "name", "prompt", "skills", "skill", "model", "provider", "base_url",
  "script", "no_agent", "monitor_script", "monitor_url", "context_from",
  "schedule", "schedule_display", "deliver", "origin", "enabled_toolsets",
  "workdir", "attach_to_session", "reasoning_effort", "failure_deliver",
  "timezone", "grace_minutes", "jitter_seconds", "catch_up", "wrap_response",
] as const

export interface HermesCronPendingSlot {
  scheduled_at: string
  at: string
  by: string
}

export interface HermesCronFireClaim {
  at: string
  by: string
  token: string
}

/** Stored record: definition layer plus scheduler-owned state (disjoint, J08). */
export interface HermesCronJob extends HermesCronJobDefinition {
  id: string
  schedule: HermesCronSchedule
  repeat: { times: number | null; completed: number }
  enabled: boolean
  state: string
  paused_at: string | null
  paused_reason: string | null
  created_at: string
  next_run_at: string | null
  last_run_at: string | null
  last_status: string | null
  last_error: string | null
  last_delivery_error?: string | null
  last_failure?: { at: string; detail: string } | null
  failure_streak: number
  monitor_state?: { hash: string; at: string; output?: string } | null
  unreachable_retry_at?: string | null
  unreachable_attempt?: number
  pending_slot?: HermesCronPendingSlot | null
  fire_claim?: HermesCronFireClaim | null
  run_claim?: HermesCronFireClaim | null
  last_dispatch?: { scheduled_at: string; dispatched_at: string; lateness_seconds: number; kind: string } | null
  manual_run_at?: string | null
  quota_hold_until?: string | null
  deliver: string
  no_agent: boolean
  prompt: string
  skills: string[]
}

export interface HermesCronMainModelPin {
  provider: string
  model: string
}

export interface HermesCronGateDeps {
  /** Exact-name dep: snapshots the main agent (provider, model) for pinned=true. */
  mainModelPin?: () => HermesCronMainModelPin | null
  /** Exact-name dep: human/operator approval for creation. Absent while requireApproval refuses by name. */
  approveCronCreate?: (input: HermesCronJobDefinition) => boolean | Promise<boolean>
  requireApproval?: boolean
  /** Threat scan override; default is the W1 memory-layers scanForThreats (prompt_scan parity). */
  threatScan?: (text: string) => string[]
  /** Lifecycle-command scan override; default is the gateway lifecycle guard below. */
  lifecycleScan?: (prompt: string, script: string | null) => string[]
}

export interface HermesCronCreateInput extends HermesCronJobDefinition {
  schedule: string | HermesCronSchedule
  repeat?: number | null | { times?: number | null; completed?: number }
  paused?: boolean
  paused_reason?: string | null
  pinned?: boolean
  enabled?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function hermesCronIso(ms: number): string {
  return new Date(ms).toISOString()
}

export function hermesCronParseIsoMs(value: unknown): number | null {
  if (typeof value !== "string" || value === "") return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

// ---------------------------------------------------------------------------
// Atomic file + directory lock primitives (0600, stale steal)
// ---------------------------------------------------------------------------

let atomicCounter = 0

function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = openSync(dir, "r")
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    // Directory fsync is unavailable on some platforms; the rename already landed.
    void (error instanceof Error ? error.message : String(error))
  }
}

/** Atomic 0600 JSON write: tmp file beside the target, fsync, rename, dir fsync. */
export function atomicWriteHermesCronJson(path: string, value: unknown): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  atomicCounter += 1
  const tmp = `${path}.tmp-${process.pid}-${atomicCounter}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  const fd = openSync(tmp, "r")
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
  fsyncDirBestEffort(dir)
}

export function atomicWriteHermesCronText(path: string, text: string): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  atomicCounter += 1
  const tmp = `${path}.tmp-${process.pid}-${atomicCounter}`
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 })
  renameSync(tmp, path)
  fsyncDirBestEffort(dir)
}

export interface HermesDirectoryLockHandle {
  owner: string
  release(): void
}

interface LockOwnerRecord {
  owner: string
  pid: number
  atMs: number
  token: string
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = isRecord(error) ? error["code"] : undefined
    return code === "EPERM"
  }
}

/**
 * One-shot directory lock (mkdir is atomic). Returns null when a live owner
 * holds it. A stale record whose pid is provably dead is stolen; a corrupt
 * record falls back to directory mtime against the injected clock.
 */
export function acquireHermesDirectoryLock(
  lockDir: string,
  opts: { owner: string; nowMs: number; staleMs?: number; pid?: number },
): HermesDirectoryLockHandle | null {
  const staleMs = opts.staleMs ?? HERMES_CRON_LOCK_STALE_MS
  const pid = opts.pid ?? process.pid
  const tryAcquire = (): HermesDirectoryLockHandle | null => {
    try {
      mkdirSync(lockDir, { recursive: false, mode: 0o700 })
    } catch (error) {
      const code = isRecord(error) ? error["code"] : undefined
      if (code === "EEXIST") return null
      throw error
    }
    const token = randomBytes(8).toString("hex")
    const record: LockOwnerRecord = { owner: opts.owner, pid, atMs: opts.nowMs, token }
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify(record), { encoding: "utf8", mode: 0o600 })
    let released = false
    return {
      owner: opts.owner,
      release(): void {
        if (released) return
        released = true
        try {
          const current = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as LockOwnerRecord
          if (current.token !== token) return
        } catch (error) {
          void (error instanceof Error ? error.message : String(error))
        }
        rmSync(lockDir, { recursive: true, force: true })
      },
    }
  }
  const first = tryAcquire()
  if (first !== null) return first
  let steal = false
  try {
    const raw = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as LockOwnerRecord
    if (typeof raw.atMs === "number" && typeof raw.pid === "number") {
      steal = !pidAlive(raw.pid) && opts.nowMs - raw.atMs >= 0 && (opts.nowMs - raw.atMs > staleMs || raw.pid !== process.pid)
      // A live same-process holder outside this counter set is never stolen from.
      if (raw.pid === process.pid) steal = opts.nowMs - raw.atMs > staleMs
    }
  } catch (error) {
    void (error instanceof Error ? error.message : String(error))
    try {
      const mtime = statSync(lockDir).mtimeMs
      steal = Math.abs(opts.nowMs - mtime) > staleMs
    } catch (statError) {
      void (statError instanceof Error ? statError.message : String(statError))
      steal = false
    }
  }
  if (!steal) return null
  rmSync(lockDir, { recursive: true, force: true })
  return tryAcquire()
}

// ---------------------------------------------------------------------------
// Timezone engine (J03): Intl wall-clock math, DST gap/fold aware
// ---------------------------------------------------------------------------

export function isValidHermesTimezone(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() === "") return false
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value.trim() })
    return true
  } catch {
    return false
  }
}

/** normalize_timezone parity: null/empty inherit (absent key), unknown IANA refuses. */
export function normalizeHermesTimezone(value: unknown): HermesCronResult<string | null> {
  if (value === null || value === undefined) return succeed(null)
  if (typeof value !== "string") return fail("hermes_cron_timezone_invalid", "timezone must be an IANA name such as 'Asia/Hong_Kong'")
  const name = value.trim()
  if (name === "") return succeed(null)
  if (!isValidHermesTimezone(name)) return fail("hermes_cron_timezone_invalid", `unknown timezone '${name}'; use an IANA key`)
  const canonical = new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone
  return succeed(canonical)
}

export function hermesSystemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

export interface HermesWallParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: number
}

const wallFormatters = new Map<string, Intl.DateTimeFormat>()

function wallFormatter(tz: string): Intl.DateTimeFormat {
  const cached = wallFormatters.get(tz)
  if (cached !== undefined) return cached
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  })
  wallFormatters.set(tz, fmt)
  return fmt
}

const WEEKDAY_SHORT: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

export function instantToWallParts(ms: number, tz: string): HermesWallParts {
  const parts = wallFormatter(tz).formatToParts(new Date(ms))
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? ""
  const hourRaw = Number(get("hour")) % 24
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: hourRaw,
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: WEEKDAY_SHORT[get("weekday")] ?? 0,
  }
}

/** UTC offset (wall minus instant) of a zone at an instant, in ms. */
export function hermesZoneOffsetMs(ms: number, tz: string): number {
  const wall = instantToWallParts(ms, tz)
  const wallAsUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  const instantSecMs = Math.floor(ms / 1000) * 1000
  return wallAsUtc - instantSecMs
}

/**
 * Wall clock to instant. Fold (ambiguous autumn hour): earliest candidate
 * first, then the second; callers needing strictly-after pick the first
 * candidate past their base. Gap (spring-forward nonexistent time): the
 * pre-transition offset shifts the result past the gap, mirroring a
 * fold=0 attach in the source semantics.
 */
export function wallTimeToInstantCandidates(
  parts: { year: number; month: number; day: number; hour: number; minute: number; second?: number },
  tz: string,
): number[] {
  const wallUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second ?? 0)
  const offsets = new Set<number>()
  for (const probe of [wallUtc - 12 * 3_600_000, wallUtc, wallUtc + 12 * 3_600_000]) {
    offsets.add(hermesZoneOffsetMs(probe, tz))
  }
  const candidates: number[] = []
  for (const offset of offsets) {
    const instant = wallUtc - offset
    const seen = instantToWallParts(instant, tz)
    if (
      seen.year === parts.year && seen.month === parts.month && seen.day === parts.day &&
      seen.hour === parts.hour && seen.minute === parts.minute && seen.second === (parts.second ?? 0)
    ) {
      candidates.push(instant)
    }
  }
  candidates.sort((a, b) => a - b)
  if (candidates.length > 0) return [...new Set(candidates)]
  // Gap: use the offset in effect before the transition (probe 12h earlier).
  const preOffset = hermesZoneOffsetMs(wallUtc - 12 * 3_600_000, tz)
  return [wallUtc - preOffset]
}

export function wallTimeToInstantMs(
  parts: { year: number; month: number; day: number; hour: number; minute: number; second?: number },
  tz: string,
): number {
  return wallTimeToInstantCandidates(parts, tz)[0]!
}

// ---------------------------------------------------------------------------
// Schedule grammar (J02) + cron engine (X02)
// ---------------------------------------------------------------------------

export function parseHermesDurationMinutes(input: string): HermesCronResult<number> {
  const match = /^(\d*)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/.exec(input.trim().toLowerCase())
  if (match === null) {
    return fail("hermes_cron_invalid_duration", `invalid duration '${input}'; use '30m', '2h', '1d', or a bare unit like 'hour'`)
  }
  const value = match[1] === "" ? 1 : Number(match[1])
  const first = match[2]![0]!
  return succeed(value * DURATION_MULTIPLIERS[first]!)
}

export interface HermesCronFieldSet {
  values: Set<number>
  restricted: boolean
}

function parseCronField(spec: string, min: number, max: number, names?: Record<string, number>): HermesCronResult<HermesCronFieldSet> {
  const values = new Set<number>()
  const restricted = spec !== "*"
  const resolveToken = (token: string): number | null => {
    const lower = token.toLowerCase()
    if (names !== undefined && lower in names) return names[lower]!
    if (!/^\d+$/.test(lower)) return null
    return Number(lower)
  }
  for (const piece of spec.split(",")) {
    if (piece === "") return fail("hermes_cron_expression_invalid", `empty list item in cron field '${spec}'`)
    const [rangePart, stepPart] = piece.split("/")
    const step = stepPart === undefined ? 1 : Number(stepPart)
    if (!Number.isInteger(step) || step <= 0) return fail("hermes_cron_expression_invalid", `invalid step in cron field '${spec}'`)
    let lo: number
    let hi: number
    if (rangePart === "*") {
      lo = min
      hi = max
    } else if (rangePart!.includes("-")) {
      const [a, b] = rangePart!.split("-")
      const av = resolveToken(a ?? "")
      const bv = resolveToken(b ?? "")
      if (av === null || bv === null) return fail("hermes_cron_expression_invalid", `invalid range in cron field '${spec}'`)
      lo = av
      hi = bv
    } else {
      const single = resolveToken(rangePart!)
      if (single === null) return fail("hermes_cron_expression_invalid", `invalid value in cron field '${spec}'`)
      lo = single
      hi = stepPart === undefined ? single : max
    }
    if (lo < min || hi > max || lo > hi) {
      return fail("hermes_cron_expression_invalid", `cron field '${spec}' is outside ${min}-${max}`)
    }
    for (let v = lo; v <= hi; v += step) values.add(v)
  }
  return succeed({ values, restricted })
}

export interface HermesCronExpression {
  seconds: HermesCronFieldSet
  minutes: HermesCronFieldSet
  hours: HermesCronFieldSet
  dom: HermesCronFieldSet
  months: HermesCronFieldSet
  dow: HermesCronFieldSet
  years: HermesCronFieldSet
  hasSeconds: boolean
}

/** Validate + parse a 5-field cron expression (6th field is the year, croniter parity). */
export function parseHermesCronExpression(expr: string): HermesCronResult<HermesCronExpression> {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5 && fields.length !== 6) {
    return fail("hermes_cron_expression_invalid", `cron expression '${expr}' must have 5 fields (minute hour day month weekday)`)
  }
  const minute = parseCronField(fields[0]!, 0, 59)
  if (!minute.ok) return minute
  const hour = parseCronField(fields[1]!, 0, 23)
  if (!hour.ok) return hour
  const dom = parseCronField(fields[2]!, 1, 31)
  if (!dom.ok) return dom
  const month = parseCronField(fields[3]!, 1, 12, MONTH_NAMES)
  if (!month.ok) return month
  const dowRaw = parseCronField(fields[4]!, 0, 7, DOW_NAMES)
  if (!dowRaw.ok) return dowRaw
  const dowValues = new Set<number>()
  for (const v of dowRaw.value.values) dowValues.add(v === 7 ? 0 : v)
  const dow: HermesCronFieldSet = { values: dowValues, restricted: dowRaw.value.restricted }
  const year = fields.length === 6 ? parseCronField(fields[5]!, 1970, 2099) : null
  if (year !== null && !year.ok) return year
  const full: HermesCronFieldSet = { values: new Set([0]), restricted: false }
  const emptyYears: HermesCronFieldSet = { values: new Set<number>(), restricted: false }
  return succeed({
    seconds: full,
    minutes: minute.value,
    hours: hour.value,
    dom: dom.value,
    months: month.value,
    dow,
    years: year !== null && year.ok ? year.value : emptyYears,
    hasSeconds: false,
  })
}

function cronDayMatches(parsed: HermesCronExpression, wall: HermesWallParts): boolean {
  const domHit = parsed.dom.values.has(wall.day)
  const dowHit = parsed.dow.values.has(wall.weekday)
  if (parsed.dom.restricted && parsed.dow.restricted) return domHit || dowHit
  if (parsed.dom.restricted) return domHit
  if (parsed.dow.restricted) return dowHit
  return true
}

/**
 * Next instant strictly after baseMs whose wall clock in tz matches expr.
 * Walks candidate days, generating hour/minute combos per matching day and
 * resolving each wall time through both DST folds.
 */
export function nextHermesCronRunMs(expr: string, baseMs: number, tz: string): HermesCronResult<number> {
  const parsedResult = parseHermesCronExpression(expr)
  if (!parsedResult.ok) return parsedResult
  const parsed = parsedResult.value
  const hours = [...parsed.hours.values].sort((a, b) => a - b)
  const minutes = [...parsed.minutes.values].sort((a, b) => a - b)
  const startWall = instantToWallParts(baseMs, tz)
  const limitMs = baseMs + 4 * 366 * 86_400_000
  for (let dayOffset = 0; dayOffset <= 4 * 366 + 2; dayOffset += 1) {
    const dayProbe = new Date(Date.UTC(startWall.year, startWall.month - 1, startWall.day + dayOffset))
    const y = dayProbe.getUTCFullYear()
    const mo = dayProbe.getUTCMonth() + 1
    if (parsed.years.values.size > 0 && !parsed.years.values.has(y)) continue
    if (!parsed.months.values.has(mo)) continue
    const wallSample = wallTimeToInstantCandidates({ year: y, month: mo, day: dayProbe.getUTCDate(), hour: 12, minute: 0 }, tz)[0]!
    const wall = instantToWallParts(wallSample, tz)
    if (!cronDayMatches(parsed, wall)) continue
    for (const hour of hours) {
      for (const minute of minutes) {
        const candidates = wallTimeToInstantCandidates({ year: y, month: mo, day: dayProbe.getUTCDate(), hour, minute }, tz)
        for (const candidate of candidates) {
          if (candidate > baseMs && candidate <= limitMs) return succeed(candidate)
        }
        void hour
        void minute
      }
    }
  }
  return fail("hermes_cron_expression_no_run", `cron expression '${expr}' has no occurrence within 4 years`)
}

export function hermesCronMatchesAt(expr: string, instantMs: number, tz: string): boolean {
  const parsedResult = parseHermesCronExpression(expr)
  if (!parsedResult.ok) return false
  const parsed = parsedResult.value
  const wall = instantToWallParts(instantMs, tz)
  return (
    parsed.minutes.values.has(wall.minute) &&
    parsed.hours.values.has(wall.hour) &&
    parsed.months.values.has(wall.month) &&
    (parsed.years.values.size === 0 || parsed.years.values.has(wall.year)) &&
    cronDayMatches(parsed, wall)
  )
}

function parseClockTime(text: string): { hour: number; minute: number } | null {
  const t = text.trim().toLowerCase().replace(/\s+/g, "")
  if (t === "noon" || t === "midday") return { hour: 12, minute: 0 }
  if (t === "midnight") return { hour: 0, minute: 0 }
  const match = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(t)
  if (match === null) return null
  let hour = Number(match[1])
  const minute = match[2] === undefined ? 0 : Number(match[2])
  const meridiem = match[3]
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (meridiem === "pm" ? 12 : 0)
  }
  if (hour > 23 || minute > 59) return null
  return { hour, minute }
}

function naturalEveryToCron(rest: string): string | null {
  const tokens = rest.toLowerCase().replace(/,/g, " ").split(/\s+/).filter((t) => t !== "")
  if (tokens.length === 0) return null
  let dow = DAYSPEC_TO_CRON_DOW[tokens[0]!]
  let idx = 1
  if (dow === undefined) {
    const days: string[] = []
    idx = tokens.length
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!
      if (tok === "and") continue
      const mapped = WEEKDAY_TO_CRON_DOW[tok]
      if (mapped === undefined) {
        idx = i
        break
      }
      if (!days.includes(mapped)) days.push(mapped)
    }
    if (days.length === 0) return null
    dow = days.join(",")
    void idx
  }
  // Recompute the token start after the day run for the weekday-list form.
  let timeStart = 1
  if (DAYSPEC_TO_CRON_DOW[tokens[0]!] === undefined) {
    timeStart = tokens.length
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!
      if (tok === "and") continue
      if (WEEKDAY_TO_CRON_DOW[tok] === undefined) {
        timeStart = i
        break
      }
    }
  }
  const timeTokens = tokens.slice(timeStart)
  const joined = timeTokens.length > 0 && timeTokens[0] === "at" ? timeTokens.slice(1).join(" ") : timeTokens.join(" ")
  if (joined.trim() === "") return null
  const parsed = parseClockTime(joined)
  if (parsed === null) return null
  return `${parsed.minute} ${parsed.hour} * * ${dow}`
}

export interface HermesCronScheduleParseOpts {
  nowMs: number
  /** Pinned job zone (or profile zone when no pin). */
  timezone?: string
}

/** parse_schedule parity: five surface forms into the three stored kinds. */
export function parseHermesCronSchedule(input: string, opts: HermesCronScheduleParseOpts): HermesCronResult<HermesCronSchedule> {
  const original = input.trim()
  const lower = original.toLowerCase()
  if (original === "") return fail("hermes_cron_schedule_invalid", "schedule is empty")
  const tz = opts.timezone ?? hermesSystemTimezone()
  const isEvery = lower.startsWith("every ")
  const rest = isEvery ? original.slice(6).trim() : lower
  const natural = naturalEveryToCron(rest)
  if (natural !== null) {
    const valid = parseHermesCronExpression(natural)
    if (!valid.ok) return valid
    return succeed({ kind: "cron", expr: natural, display: original })
  }
  if (isEvery) {
    const duration = parseHermesDurationMinutes(rest)
    if (!duration.ok) return duration
    if (duration.value <= 0) return fail("hermes_cron_schedule_invalid", "interval duration must be positive")
    return succeed({ kind: "interval", minutes: duration.value, display: `every ${duration.value}m` })
  }
  const parts = original.split(/\s+/)
  if (parts.length >= 5 && parts.slice(0, 5).every((p) => /^[A-Za-z0-9*,\-/]+$/.test(p))) {
    const expr = parts.length === 5 || parts.length === 6 ? parts.slice(0, 6).join(" ") : original
    const valid = parseHermesCronExpression(expr)
    if (!valid.ok) return valid
    return succeed({ kind: "cron", expr, display: original })
  }
  if (original.includes("T") || /^\d{4}-\d{2}-\d{2}/.test(original)) {
    const naive = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(original)
    if (naive !== null) {
      const ms = wallTimeToInstantMs(
        { year: Number(naive[1]), month: Number(naive[2]), day: Number(naive[3]), hour: Number(naive[4]), minute: Number(naive[5]), second: naive[6] === undefined ? 0 : Number(naive[6]) },
        tz,
      )
      const date = new Date(ms)
      const display = `once at ${date.toISOString().slice(0, 16).replace("T", " ")}`
      return succeed({ kind: "once", run_at: hermesCronIso(ms), display })
    }
    const parsed = Date.parse(original)
    if (!Number.isFinite(parsed)) return fail("hermes_cron_schedule_invalid", `invalid timestamp '${original}'`)
    return succeed({ kind: "once", run_at: hermesCronIso(parsed), display: `once at ${original.slice(0, 16)}` })
  }
  if (lower.startsWith("in ")) {
    const duration = parseHermesDurationMinutes(original.slice(3).trim())
    if (!duration.ok) return duration
    const runAt = opts.nowMs + duration.value * 60_000
    return succeed({ kind: "once", run_at: hermesCronIso(runAt), display: `once in ${original.slice(3).trim()}` })
  }
  const bareDuration = parseHermesDurationMinutes(original)
  if (bareDuration.ok) {
    if (bareDuration.value <= 0) return fail("hermes_cron_schedule_invalid", "interval duration must be positive")
    return succeed({ kind: "interval", minutes: bareDuration.value, display: `every ${bareDuration.value}m` })
  }
  return fail(
    "hermes_cron_schedule_invalid",
    `invalid schedule '${original}'; use an interval ('30m', 'every 30m'), a one-shot delay ('in 30m'), a weekly phrase ('every monday 9am', 'weekdays at 9am'), a cron expression ('0 9 * * *'), or an ISO timestamp ('2026-02-03T14:00:00')`,
  )
}

/**
 * compute_next_run parity. One-shots: recoverable only inside the 120s grace
 * and never after a run. Intervals add elapsed minutes in UTC epoch terms so
 * the duration survives offset changes. Cron matches the zone wall clock.
 */
export function computeHermesCronNextRunMs(
  schedule: HermesCronSchedule,
  opts: { baseMs: number; timezone?: string; lastRunMs?: number | null },
): HermesCronResult<number | null> {
  const tz = opts.timezone ?? hermesSystemTimezone()
  if (schedule.kind === "once") {
    if (opts.lastRunMs !== null && opts.lastRunMs !== undefined) return succeed(null)
    const runAt = hermesCronParseIsoMs(schedule.run_at)
    if (runAt === null) return succeed(null)
    if (opts.baseMs - runAt > HERMES_CRON_ONESHOT_GRACE_SECONDS * 1000) return succeed(null)
    return succeed(runAt)
  }
  if (schedule.kind === "interval") {
    if (!(schedule.minutes > 0)) return succeed(null)
    return succeed(opts.baseMs + schedule.minutes * 60_000)
  }
  const next = nextHermesCronRunMs(schedule.expr, opts.baseMs, tz)
  if (!next.ok) return next
  return succeed(next.value)
}

export function hermesCronSchedulePeriodSeconds(schedule: HermesCronSchedule, baseMs: number, tz: string): number | null {
  if (schedule.kind === "interval") return schedule.minutes * 60
  if (schedule.kind !== "cron") return null
  const first = nextHermesCronRunMs(schedule.expr, baseMs, tz)
  if (!first.ok) return null
  const second = nextHermesCronRunMs(schedule.expr, first.value, tz)
  if (!second.ok) return null
  const gap = (second.value - first.value) / 1000
  return gap > 0 ? gap : null
}

/** _compute_grace_seconds parity: override floored at 120s, else half period clamped 120..7200. */
export function computeHermesCronGraceSeconds(schedule: HermesCronSchedule, graceMinutes: unknown, periodSeconds?: number | null): number {
  if (typeof graceMinutes === "number" && Number.isFinite(graceMinutes)) {
    return Math.max(Math.floor(graceMinutes) * 60, HERMES_CRON_MIN_GRACE_SECONDS)
  }
  const period = periodSeconds ?? (schedule.kind === "interval" ? schedule.minutes * 60 : null)
  if (period === null || !(period > 0)) return HERMES_CRON_MIN_GRACE_SECONDS
  return Math.max(HERMES_CRON_MIN_GRACE_SECONDS, Math.min(Math.floor(period / 2), HERMES_CRON_MAX_GRACE_SECONDS))
}

export function classifyHermesCronDispatchLateness(latenessSeconds: number, graceSeconds: number): string {
  if (latenessSeconds > graceSeconds) return "catch_up"
  if (latenessSeconds > HERMES_CRON_LATE_TOLERANCE_SECONDS) return "late"
  return "on_time"
}

/** Deterministic spread offset (occurrences.spread_offset_seconds parity), cron kind only. */
export function hermesCronSpreadOffsetSeconds(input: {
  jobId: string
  slotMs: number
  jitterSeconds: number | null | undefined
  kind: string
  graceSeconds: number
  salt: string
}): number {
  if (input.kind !== "cron" || !input.jitterSeconds) return 0
  const cap = Math.max(0, input.graceSeconds - 60)
  const bound = Math.min(Math.floor(input.jitterSeconds), cap)
  if (bound <= 0) return 0
  const digest = createHash("sha256").update(`${input.salt}|${input.jobId}|${hermesCronIso(input.slotMs)}`).digest()
  const value = digest.readBigUInt64BE(0)
  return Number(value % BigInt(bound + 1))
}

// ---------------------------------------------------------------------------
// Creation safety gates (J10) + invariants (J09)
// ---------------------------------------------------------------------------

const LIFECYCLE_PATTERNS: Array<{ id: string; pattern: RegExp }> = [
  { id: "gateway_lifecycle_command", pattern: /\bhermes\s+gateway\s+(restart|stop)\b/i },
  { id: "gateway_lifecycle_service", pattern: /\b(launchctl|systemctl|service)\b[^\n]{0,80}\bhermes\b/i },
  { id: "gateway_lifecycle_kill", pattern: /\bkill\b[^\n]{0,80}\b(hermes|gateway)\b/i },
  { id: "gateway_lifecycle_killall", pattern: /\b(killall|pkill)\b[^\n]{0,80}\b(hermes|gateway)\b/i },
]

export function scanHermesCronLifecycle(prompt: string, script: string | null): string[] {
  const findings = new Set<string>()
  for (const text of [prompt, script ?? ""]) {
    for (const { id, pattern } of LIFECYCLE_PATTERNS) {
      if (pattern.test(text)) findings.add(id)
    }
  }
  return [...findings]
}

function optionalText(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

function scriptIsCommandLine(script: string, profileHome: string): boolean {
  if (!/\s/.test(script.trim())) return false
  const candidate = script.trim().startsWith("/") ? script.trim() : join(profileHome, "scripts", script.trim())
  return !existsSync(candidate)
}

export interface HermesCronInvariantInput {
  schedule: HermesCronSchedule
  monitor_script?: string | null
  monitor_url?: string | null
  no_agent?: boolean
  script?: string | null
  paused?: boolean
  paused_reason?: string | null
  grace_minutes?: number | null
  timezone?: string | null
  prompt?: string
  skills?: string[]
  workdir?: string | null
}

/** jobs_invariants parity, enforced identically at create and update. */
export function validateHermesCronInvariants(input: HermesCronInvariantInput, profileHome: string): HermesCronResult<true> {
  if (input.monitor_script && input.monitor_url) {
    return fail("hermes_cron_invariant_refused", "monitor_script and monitor_url are mutually exclusive; pick one monitor source")
  }
  if ((input.monitor_script || input.monitor_url) && input.no_agent === true) {
    return fail("hermes_cron_invariant_refused", "monitor_script/monitor_url cannot be combined with no_agent; the monitor gates the agent run")
  }
  if (input.no_agent === true && !optionalText(input.script)) {
    return fail("hermes_cron_invariant_refused", "no_agent requires a script; with no agent and no script there is nothing to run")
  }
  if (optionalText(input.script) !== null && scriptIsCommandLine(optionalText(input.script)!, profileHome)) {
    return fail("hermes_cron_invariant_refused", `script must name a file under ${join(profileHome, "scripts")}/, not a shell command line`)
  }
  if (input.paused_reason !== undefined && input.paused_reason !== null && input.paused_reason !== "" && input.paused !== true) {
    return fail("hermes_cron_invariant_refused", "paused_reason requires paused=true")
  }
  if (typeof input.grace_minutes === "number") {
    if (!Number.isInteger(input.grace_minutes) || input.grace_minutes < 0 || input.grace_minutes > HERMES_CRON_MAX_GRACE_MINUTES) {
      return fail("hermes_cron_invariant_refused", `grace_minutes must be an integer between 0 and ${HERMES_CRON_MAX_GRACE_MINUTES}`)
    }
    if (input.schedule.kind !== "cron") {
      return fail("hermes_cron_invariant_refused", `grace_minutes only applies to cron schedules; this schedule kind is '${input.schedule.kind}'`)
    }
  }
  if (input.timezone !== undefined && input.timezone !== null && input.timezone !== "") {
    const tz = normalizeHermesTimezone(input.timezone)
    if (!tz.ok) return tz
  }
  const promptText = (input.prompt ?? "").trim()
  if (promptText === "" && !optionalText(input.script) && (input.skills === undefined || input.skills.length === 0)) {
    return fail("hermes_cron_empty_payload", "cron job payload is empty: provide a prompt, a script, or skills")
  }
  if (optionalText(input.workdir) !== null && !optionalText(input.workdir)!.startsWith("/")) {
    return fail("hermes_cron_invariant_refused", "workdir must be an absolute path")
  }
  return succeed(true)
}

// ---------------------------------------------------------------------------
// Two-layer merge (J08)
// ---------------------------------------------------------------------------

/**
 * merge_job_definition parity: authored fields refresh from the incoming
 * record while scheduler-owned state (repeat.completed, next_run_at,
 * claims, counters) is preserved. Optional authored keys clear when the
 * incoming record sets them to null; absent keys keep the local value.
 */
export function mergeHermesCronJobDefinition(local: HermesCronJob, authored: HermesCronJobDefinition): HermesCronJob {
  const merged: HermesCronJob = { ...local }
  const record = authored as Record<string, unknown>
  for (const field of HERMES_CRON_JOB_DEFINITION_FIELDS) {
    if (field in record) {
      ;(merged as unknown as Record<string, unknown>)[field] = record[field]
    }
  }
  if (authored.interpreter !== undefined) merged.interpreter = authored.interpreter
  const repeatInput = (authored as { repeat?: { times?: number | null } }).repeat
  merged.repeat = {
    completed: local.repeat?.completed ?? 0,
    times: repeatInput?.times !== undefined ? repeatInput.times : (local.repeat?.times ?? null),
  }
  if (merged.timezone === null || merged.timezone === "") delete merged.timezone
  if (merged.grace_minutes === null || merged.grace_minutes === undefined) delete merged.grace_minutes
  if (merged.jitter_seconds === null || merged.jitter_seconds === undefined || merged.jitter_seconds === 0) delete merged.jitter_seconds
  if (merged.catch_up === null || merged.catch_up === undefined) delete merged.catch_up
  if (merged.wrap_response === null || merged.wrap_response === undefined) delete merged.wrap_response
  if (merged.failure_deliver === null || merged.failure_deliver === undefined) delete merged.failure_deliver
  if (merged.attach_to_session === null || merged.attach_to_session === undefined) delete merged.attach_to_session
  if (merged.reasoning_effort === null || merged.reasoning_effort === undefined) delete merged.reasoning_effort
  if (merged.interpreter === null || merged.interpreter === undefined) delete merged.interpreter
  return merged
}

// ---------------------------------------------------------------------------
// The store (J01): per-profile jobs.json + directory lock
// ---------------------------------------------------------------------------

export interface HermesCronStoreOpts {
  nowMs?: () => number
  timezone?: string
  idGen?: () => string
  ownerId?: string
  gates?: HermesCronGateDeps
  lockStaleMs?: number
}

export class HermesCronStore {
  readonly profileHome: string
  readonly cronDir: string
  readonly jobsFile: string
  readonly lockDir: string
  readonly profileTimezone: string
  private readonly nowFn: () => number
  private readonly idGen: () => string
  private readonly ownerIdValue: string
  private readonly gates: HermesCronGateDeps
  private readonly lockStaleMs: number
  private lockDepth = 0

  constructor(profileHome: string, opts: HermesCronStoreOpts = {}) {
    if (typeof profileHome !== "string" || profileHome.trim() === "") {
      throw new Error("HermesCronStore requires a non-empty profileHome")
    }
    this.profileHome = resolve(profileHome)
    this.cronDir = join(this.profileHome, "cron")
    this.jobsFile = join(this.cronDir, "jobs.json")
    this.lockDir = join(this.cronDir, ".jobs.lockdir")
    this.profileTimezone = opts.timezone ?? hermesSystemTimezone()
    this.nowFn = opts.nowMs ?? (() => Date.now())
    this.idGen = opts.idGen ?? (() => randomBytes(6).toString("hex"))
    this.ownerIdValue = opts.ownerId ?? `${process.pid}:${randomBytes(4).toString("hex")}`
    this.gates = opts.gates ?? {}
    this.lockStaleMs = opts.lockStaleMs ?? HERMES_CRON_LOCK_STALE_MS
  }

  ownerId(): string {
    return this.ownerIdValue
  }

  nowMs(): number {
    return this.nowFn()
  }

  jobTimezone(job: HermesCronJob): string {
    return typeof job.timezone === "string" && job.timezone !== "" && isValidHermesTimezone(job.timezone)
      ? job.timezone
      : this.profileTimezone
  }

  ensureDirs(): void {
    mkdirSync(join(this.cronDir, "output"), { recursive: true, mode: 0o700 })
  }

  spreadSalt(): string {
    const path = join(this.cronDir, "spread_salt")
    try {
      if (!existsSync(path)) {
        writeFileSync(path, randomBytes(16).toString("hex"), { encoding: "utf8", mode: 0o600, flag: "wx" })
      }
    } catch (error) {
      void (error instanceof Error ? error.message : String(error))
      return ""
    }
    try {
      return readFileSync(path, "utf8").trim()
    } catch (error) {
      void (error instanceof Error ? error.message : String(error))
      return ""
    }
  }

  loadJobsRaw(): HermesCronResult<HermesCronJob[]> {
    this.ensureDirs()
    if (!existsSync(this.jobsFile)) return succeed([])
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.jobsFile, "utf8")) as unknown
    } catch (error) {
      return fail("hermes_cron_store_corrupt", `jobs store at ${this.jobsFile} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!Array.isArray(parsed)) return fail("hermes_cron_store_corrupt", "jobs store root is not an array")
    const jobs: HermesCronJob[] = []
    for (const entry of parsed) {
      if (!isRecord(entry) || typeof entry["id"] !== "string") continue
      jobs.push(entry as unknown as HermesCronJob)
    }
    return succeed(jobs)
  }

  saveJobs(jobs: readonly HermesCronJob[]): HermesCronResult<true> {
    try {
      this.ensureDirs()
      atomicWriteHermesCronJson(this.jobsFile, jobs)
      return succeed(true)
    } catch (error) {
      return fail("hermes_cron_store_unwritable", `jobs store write failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Serialize one load-modify-save section. Synchronous: contended live lock
   * refuses with hermes_cron_lock_contended instead of waiting (features own
   * no timers; the next daemon tick retries).
   */
  withLock<T>(fn: () => HermesCronResult<T>): HermesCronResult<T> {
    if (this.lockDepth > 0) {
      this.lockDepth += 1
      try {
        return fn()
      } finally {
        this.lockDepth -= 1
      }
    }
    this.ensureDirs()
    const handle = acquireHermesDirectoryLock(this.lockDir, {
      owner: this.ownerIdValue,
      nowMs: this.nowFn(),
      staleMs: this.lockStaleMs,
    })
    if (handle === null) {
      return fail("hermes_cron_lock_contended", `cron jobs lock is held by a live owner at ${this.lockDir}; retry on the next tick`)
    }
    this.lockDepth = 1
    try {
      return fn()
    } finally {
      this.lockDepth = 0
      handle.release()
    }
  }

  private mutate<T>(fn: (jobs: HermesCronJob[]) => HermesCronResult<T>): HermesCronResult<T> {
    return this.withLock(() => {
      const loaded = this.loadJobsRaw()
      if (!loaded.ok) return loaded
      const jobs = loaded.value
      const result = fn(jobs)
      if (!result.ok) return result
      const saved = this.saveJobs(jobs)
      if (!saved.ok) return saved
      return result
    })
  }

  listJobs(includeDisabled = false): HermesCronResult<HermesCronJob[]> {
    const loaded = this.loadJobsRaw()
    if (!loaded.ok) return loaded
    const jobs = includeDisabled ? loaded.value : loaded.value.filter((j) => j.enabled !== false)
    return succeed(jobs.map((j) => structuredClone(j)))
  }

  getJob(jobId: string): HermesCronResult<HermesCronJob | null> {
    const loaded = this.loadJobsRaw()
    if (!loaded.ok) return loaded
    const found = loaded.value.find((j) => j.id === jobId)
    return succeed(found !== undefined ? structuredClone(found) : null)
  }

  /** resolve_job_ref parity: exact id wins, case-insensitive name, ambiguous refuses. */
  resolveJobRef(ref: string): HermesCronResult<HermesCronJob> {
    const loaded = this.loadJobsRaw()
    if (!loaded.ok) return loaded
    const byId = loaded.value.find((j) => j.id === ref)
    if (byId !== undefined) return succeed(structuredClone(byId))
    const lower = ref.toLowerCase()
    const matches = loaded.value.filter((j) => typeof j.name === "string" && j.name.toLowerCase() === lower)
    if (matches.length === 0) return fail("hermes_cron_job_not_found", `no cron job matches '${ref}'`)
    if (matches.length > 1) {
      return fail("hermes_cron_job_ambiguous", `job name '${ref}' is ambiguous; use the job id`, {
        matches: matches.map((m) => m.id),
      })
    }
    return succeed(structuredClone(matches[0]!))
  }

  private resolveSchedule(input: HermesCronCreateInput, timezone: string | null): HermesCronResult<HermesCronSchedule> {
    if (typeof input.schedule !== "string") return succeed(input.schedule)
    return parseHermesCronSchedule(input.schedule, { nowMs: this.nowFn(), timezone: timezone ?? this.profileTimezone })
  }

  private async runCreateGates(definition: HermesCronJobDefinition, gates: HermesCronGateDeps): Promise<HermesCronResult<true>> {
    const threatScan = gates.threatScan ?? scanForThreats
    const promptText = definition.prompt ?? ""
    const findings = [...threatScan(promptText), ...threatScan(definition.script ?? "")]
    if (findings.length > 0) {
      return fail("hermes_cron_threat_scan_refused", `creation refused: prompt/script matched threat patterns (${[...new Set(findings)].join(", ")})`)
    }
    const lifecycleScan = gates.lifecycleScan ?? scanHermesCronLifecycle
    const lifecycle = lifecycleScan(promptText, definition.script ?? null)
    if (definition.script !== null && definition.script !== undefined) {
      lifecycle.push(...lifecycleScan("", definition.script))
    }
    if (lifecycle.length > 0) {
      return fail("hermes_cron_lifecycle_refused", `creation refused: prompt/script contains gateway lifecycle command(s) (${[...new Set(lifecycle)].join(", ")})`)
    }
    const requireApproval = gates.requireApproval ?? this.gates.requireApproval ?? false
    const approve = gates.approveCronCreate ?? this.gates.approveCronCreate
    if (requireApproval) {
      if (approve === undefined) {
        return fail("hermes_cron_approval_missing", "creation requires approval but no approveCronCreate dependency was provided by exact name; refusing instead of faking a grant", { missingDep: "approveCronCreate" })
      }
      const approved = await approve(definition)
      if (!approved) return fail("hermes_cron_approval_refused", "creation refused by the approveCronCreate dependency")
    }
    return succeed(true)
  }

  async createJob(input: HermesCronCreateInput, gateOverrides?: HermesCronGateDeps): Promise<HermesCronResult<HermesCronJob>> {
    const gates: HermesCronGateDeps = { ...this.gates, ...(gateOverrides ?? {}) }
    const tzResult = normalizeHermesTimezone(input.timezone ?? undefined)
    if (!tzResult.ok) return tzResult
    const timezone = tzResult.value
    const scheduleResult = this.resolveSchedule(input, timezone)
    if (!scheduleResult.ok) return scheduleResult
    const schedule = scheduleResult.value
    const definition: HermesCronJobDefinition = {
      name: optionalText(input.name) ?? undefined,
      prompt: (input.prompt ?? "").trim(),
      skills: input.skills !== undefined ? [...input.skills] : (typeof input.skill === "string" ? [input.skill] : []),
      skill: input.skill ?? (input.skills !== undefined && input.skills.length > 0 ? input.skills[0]! : null),
      model: input.model ?? null,
      provider: input.provider ?? null,
      base_url: input.base_url ?? null,
      script: optionalText(input.script),
      no_agent: input.no_agent === true,
      monitor_script: optionalText(input.monitor_script),
      monitor_url: optionalText(input.monitor_url),
      context_from: input.context_from ?? null,
      schedule,
      deliver: input.deliver ?? (input.origin ? "origin" : "local"),
      origin: input.origin ?? null,
      enabled_toolsets: input.enabled_toolsets ?? null,
      workdir: optionalText(input.workdir),
      attach_to_session: input.attach_to_session ?? null,
      reasoning_effort: optionalText(input.reasoning_effort),
      failure_deliver: optionalText(input.failure_deliver),
      interpreter: optionalText(input.interpreter),
      catch_up: input.catch_up ?? null,
      wrap_response: input.wrap_response ?? null,
    }
    if (timezone !== null) definition.timezone = timezone
    if (typeof input.grace_minutes === "number") definition.grace_minutes = input.grace_minutes
    if (typeof input.jitter_seconds === "number" && input.jitter_seconds !== 0) definition.jitter_seconds = input.jitter_seconds
    if (input.pinned === true && !optionalText(definition.model)) {
      const pinDep = gates.mainModelPin ?? this.gates.mainModelPin
      if (pinDep === undefined) {
        return fail("hermes_cron_main_model_pin_missing", "pinned=true requires the mainModelPin dependency by exact name to snapshot the main agent model; refusing instead of silently leaving the job unpinned", { missingDep: "mainModelPin" })
      }
      const pin = pinDep()
      if (pin === null) {
        return fail("hermes_cron_main_model_pin_missing", "mainModelPin dependency returned no main model; refusing instead of silently leaving the job unpinned", { missingDep: "mainModelPin" })
      }
      definition.provider = pin.provider
      definition.model = pin.model
    }
    if (input.pinned === false) {
      definition.provider = null
      definition.model = null
    }
    const invariants = validateHermesCronInvariants(
      {
        schedule,
        monitor_script: definition.monitor_script,
        monitor_url: definition.monitor_url,
        no_agent: definition.no_agent,
        script: definition.script,
        paused: input.paused === true,
        paused_reason: input.paused_reason ?? null,
        grace_minutes: definition.grace_minutes ?? null,
        timezone,
        prompt: definition.prompt,
        skills: definition.skills,
        workdir: definition.workdir,
      },
      this.profileHome,
    )
    if (!invariants.ok) return invariants
    const gateResult = await this.runCreateGates(definition, gates)
    if (!gateResult.ok) return gateResult
    const nowIso = hermesCronIso(this.nowFn())
    let repeatTimes: number | null
    if (typeof input.repeat === "number") {
      repeatTimes = input.repeat > 0 ? Math.floor(input.repeat) : null
    } else if (isRecord(input.repeat)) {
      repeatTimes = typeof input.repeat.times === "number" && input.repeat.times > 0 ? Math.floor(input.repeat.times) : null
    } else {
      repeatTimes = null
    }
    if (schedule.kind === "once" && repeatTimes === null && input.repeat === undefined) repeatTimes = 1
    const paused = input.paused === true
    let nextRunMs: number | null = null
    if (!paused) {
      const computed = computeHermesCronNextRunMs(schedule, {
        baseMs: this.nowFn(),
        timezone: timezone ?? this.profileTimezone,
      })
      if (!computed.ok) return computed
      if (schedule.kind === "once" && computed.value === null) {
        return fail("hermes_cron_oneshot_past_grace", `requested one-shot time ${schedule.run_at} is more than ${HERMES_CRON_ONESHOT_GRACE_SECONDS}s in the past and cannot be scheduled`)
      }
      nextRunMs = computed.value
    }
    const labelSource = (definition.prompt !== "" && definition.prompt !== undefined ? definition.prompt : definition.skills?.[0] ?? definition.script ?? "cron job") as string
    const job: HermesCronJob = {
      ...definition,
      id: this.idGen(),
      name: optionalText(input.name) ?? labelSource.slice(0, 50).trim(),
      schedule,
      schedule_display: schedule.display,
      repeat: { times: repeatTimes, completed: 0 },
      enabled: !paused,
      state: paused ? "paused" : "scheduled",
      paused_at: paused ? nowIso : null,
      paused_reason: paused ? (optionalText(input.paused_reason) ?? "Created paused; awaiting operator approval.") : null,
      created_at: nowIso,
      next_run_at: paused ? null : nextRunMs !== null ? hermesCronIso(nextRunMs) : null,
      last_run_at: null,
      last_status: null,
      last_error: null,
      failure_streak: 0,
      monitor_state: null,
      deliver: definition.deliver ?? "local",
      no_agent: definition.no_agent === true,
      prompt: definition.prompt ?? "",
      skills: definition.skills ?? [],
    }
    return this.mutate((jobs) => {
      jobs.push(job)
      return succeed(structuredClone(job))
    })
  }

  async updateJob(ref: string, updates: HermesCronCreateInput, gateOverrides?: HermesCronGateDeps): Promise<HermesCronResult<HermesCronJob>> {
    const resolved = this.resolveJobRef(ref)
    if (!resolved.ok) return resolved
    const local = resolved.value
    const immutable = ["id", "created_at", "createdAt"].filter((k) => k in (updates as unknown as Record<string, unknown>))
    if (immutable.length > 0) {
      return fail("hermes_cron_field_immutable", `cron job field(s) cannot be updated: ${immutable.join(", ")}`)
    }
    const gates: HermesCronGateDeps = { ...this.gates, ...(gateOverrides ?? {}) }
    const mergedDef = mergeHermesCronJobDefinition(local, updates as HermesCronJobDefinition)
    // Repeat re-derivation on kind flips (explicit repeat in the update wins).
    const repeatInput = (updates as { repeat?: unknown }).repeat
    if (repeatInput !== undefined) {
      if (typeof repeatInput === "number") {
        mergedDef.repeat = { times: repeatInput > 0 ? Math.floor(repeatInput) : null, completed: local.repeat.completed }
      } else if (isRecord(repeatInput)) {
        const times = repeatInput["times"]
        mergedDef.repeat = {
          times: typeof times === "number" && times > 0 ? Math.floor(times) : null,
          completed: typeof repeatInput["completed"] === "number" ? repeatInput["completed"] : local.repeat.completed,
        }
      }
    }
    const tzResult = normalizeHermesTimezone(mergedDef.timezone ?? undefined)
    if (!tzResult.ok) return tzResult
    if (tzResult.value !== null) mergedDef.timezone = tzResult.value
    else delete mergedDef.timezone
    let schedule = mergedDef.schedule as HermesCronSchedule
    if (typeof schedule === "string") {
      const parsed = this.resolveSchedule(
        { schedule: schedule as string, timezone: mergedDef.timezone },
        (mergedDef.timezone as string | undefined) ?? null,
      )
      if (!parsed.ok) return parsed
      schedule = parsed.value
    }
    const oldKind = local.schedule.kind
    mergedDef.schedule = schedule
    mergedDef.schedule_display = schedule.display
    if (repeatInput === undefined && oldKind !== schedule.kind) {
      let times = local.repeat.times
      if (schedule.kind === "once" && times === null) times = 1
      else if (schedule.kind !== "once" && oldKind === "once" && times === 1) times = null
      mergedDef.repeat = { times, completed: local.repeat.completed }
    }
    if (updates.pinned === true && !optionalText(mergedDef.model)) {
      const pinDep = gates.mainModelPin ?? this.gates.mainModelPin
      if (pinDep === undefined) {
        return fail("hermes_cron_main_model_pin_missing", "pinned=true requires the mainModelPin dependency by exact name; refusing instead of silently leaving the job unpinned", { missingDep: "mainModelPin" })
      }
      const pin = pinDep()
      if (pin === null) {
        return fail("hermes_cron_main_model_pin_missing", "mainModelPin dependency returned no main model; refusing", { missingDep: "mainModelPin" })
      }
      mergedDef.provider = pin.provider
      mergedDef.model = pin.model
    }
    if (updates.pinned === false && updates.model === undefined) {
      mergedDef.provider = null
      mergedDef.model = null
    }
    const invariants = validateHermesCronInvariants(
      {
        schedule,
        monitor_script: mergedDef.monitor_script,
        monitor_url: mergedDef.monitor_url,
        no_agent: mergedDef.no_agent,
        script: mergedDef.script,
        paused: updates.paused === true || mergedDef.state === "paused",
        paused_reason: updates.paused_reason ?? mergedDef.paused_reason ?? null,
        grace_minutes: mergedDef.grace_minutes ?? null,
        timezone: mergedDef.timezone ?? null,
        prompt: mergedDef.prompt,
        skills: mergedDef.skills,
        workdir: mergedDef.workdir,
      },
      this.profileHome,
    )
    if (!invariants.ok) return invariants
    if (typeof updates.prompt === "string" || typeof updates.script === "string") {
      const gateResult = await this.runCreateGates(
        { prompt: mergedDef.prompt, script: mergedDef.script ?? null },
        gates,
      )
      if (!gateResult.ok) return gateResult
    }
    const terminalStates = new Set(["completed"])
    if (terminalStates.has(local.state) && updates.enabled === true) {
      return fail("hermes_cron_terminal_activation_refused", `cannot activate terminal cron job '${local.name}' through update; use resume`)
    }
    const scheduleChanged = JSON.stringify(local.schedule) !== JSON.stringify(schedule) || local.timezone !== mergedDef.timezone
    const updated: HermesCronJob = { ...mergedDef, schedule }
    if (updated.state !== "paused" && scheduleChanged) {
      const computed = computeHermesCronNextRunMs(schedule, {
        baseMs: this.nowFn(),
        timezone: this.jobTimezone(updated),
        lastRunMs: hermesCronParseIsoMs(updated.last_run_at),
      })
      if (!computed.ok) return computed
      if (schedule.kind === "once" && computed.value === null) {
        return fail("hermes_cron_oneshot_past_grace", `requested one-shot time ${schedule.run_at} is more than ${HERMES_CRON_ONESHOT_GRACE_SECONDS}s in the past and cannot be scheduled`)
      }
      updated.next_run_at = computed.value !== null ? hermesCronIso(computed.value) : null
    }
    if (scheduleChanged || updates.enabled !== undefined || updates.paused !== undefined) {
      delete updated.pending_slot
    }
    if (updates.paused === true) {
      updated.state = "paused"
      updated.enabled = false
      updated.paused_at = hermesCronIso(this.nowFn())
      updated.paused_reason = optionalText(updates.paused_reason) ?? "Paused by update."
      updated.next_run_at = null
    }
    return this.mutate((jobs) => {
      const index = jobs.findIndex((j) => j.id === local.id)
      if (index === -1) return fail("hermes_cron_job_not_found", `no cron job with id '${local.id}'`)
      jobs[index] = updated
      return succeed(structuredClone(updated))
    })
  }

  removeJob(ref: string): HermesCronResult<HermesCronJob> {
    const resolved = this.resolveJobRef(ref)
    if (!resolved.ok) return resolved
    return this.mutate((jobs) => {
      const index = jobs.findIndex((j) => j.id === resolved.value.id)
      if (index === -1) return fail("hermes_cron_job_not_found", `no cron job with id '${resolved.value.id}'`)
      const [removed] = jobs.splice(index, 1)
      return succeed(removed!)
    })
  }

  pauseJob(ref: string, reason?: string, opts: { skipMissed?: boolean } = {}): HermesCronResult<HermesCronJob> {
    const resolved = this.resolveJobRef(ref)
    if (!resolved.ok) return resolved
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === resolved.value.id)
      if (job === undefined) return fail("hermes_cron_job_not_found", `no cron job with id '${resolved.value.id}'`)
      job.enabled = false
      job.state = "paused"
      job.paused_at = hermesCronIso(this.nowFn())
      job.paused_reason = optionalText(reason) ?? "Paused by operator."
      job.next_run_at = null
      delete job.pending_slot
      if (opts.skipMissed === true) job.manual_run_at = "skip_missed_on_resume"
      return succeed(structuredClone(job))
    })
  }

  resumeJob(ref: string, opts: { runNow?: boolean; atMs?: number } = {}): HermesCronResult<HermesCronJob> {
    const resolved = this.resolveJobRef(ref)
    if (!resolved.ok) return resolved
    const record = resolved.value
    const nowMs = opts.atMs ?? this.nowFn()
    const skipMissed = record.manual_run_at === "skip_missed_on_resume"
    let nextRunMs: number | null = null
    if (!opts.runNow) {
      const computed = computeHermesCronNextRunMs(record.schedule, {
        baseMs: nowMs,
        timezone: this.jobTimezone(record),
        lastRunMs: hermesCronParseIsoMs(record.last_run_at),
      })
      if (!computed.ok) return computed
      if (record.schedule.kind === "once" && computed.value === null && record.catch_up !== true) {
        return fail("hermes_cron_oneshot_past_grace", `one-shot time ${record.schedule.run_at} is past the ${HERMES_CRON_ONESHOT_GRACE_SECONDS}s grace window and will never fire`)
      }
      nextRunMs = computed.value
      // skip_missed resume: first occurrence strictly after now.
      if (skipMissed && nextRunMs !== null && nextRunMs <= nowMs && record.schedule.kind !== "once") {
        const advanced = computeHermesCronNextRunMs(record.schedule, { baseMs: nowMs, timezone: this.jobTimezone(record) })
        if (advanced.ok) nextRunMs = advanced.value
      }
    }
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === record.id)
      if (job === undefined) return fail("hermes_cron_job_not_found", `no cron job with id '${record.id}'`)
      job.enabled = true
      job.state = "scheduled"
      job.paused_at = null
      job.paused_reason = null
      delete job.manual_run_at
      delete job.pending_slot
      job.next_run_at = opts.runNow === true ? hermesCronIso(nowMs) : nextRunMs !== null ? hermesCronIso(nextRunMs) : null
      if (opts.runNow === true) job.manual_run_at = job.next_run_at
      return succeed(structuredClone(job))
    })
  }

  rearmOneshot(ref: string): HermesCronResult<HermesCronJob> {
    const resolved = this.resolveJobRef(ref)
    if (!resolved.ok) return resolved
    if (resolved.value.schedule.kind !== "once") {
      return fail("hermes_cron_not_oneshot", "rearm applies only to one-shot jobs")
    }
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === resolved.value.id)
      if (job === undefined) return fail("hermes_cron_job_not_found", `no cron job with id '${resolved.value.id}'`)
      job.enabled = true
      job.state = "scheduled"
      job.last_run_at = null
      job.repeat.completed = 0
      const runAt = hermesCronParseIsoMs((job.schedule as { run_at: string }).run_at)
      job.next_run_at = runAt !== null ? hermesCronIso(runAt) : null
      delete job.pending_slot
      return succeed(structuredClone(job))
    })
  }

  /**
   * claim_job_for_fire parity: CAS fire_claim with a per-acquisition fencing
   * token. Loses when a claim younger than the TTL exists, the job is
   * paused/terminal (unless force), or the named occurrence is already taken
   * (checked by the engine ledger before calling).
   */
  claimJobForFire(
    jobId: string,
    opts: { nowMs: number; by?: string; manual?: boolean; force?: boolean; token?: string },
  ): HermesCronResult<{ job: HermesCronJob; token: string; scheduledInstantMs: number | null }> {
    const token = opts.token ?? randomBytes(8).toString("hex")
    const by = opts.by ?? this.ownerIdValue
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === jobId)
      if (job === undefined) return fail("hermes_cron_job_not_found", `no cron job with id '${jobId}'`)
      if (job.state === "completed" && !opts.force) {
        return fail("hermes_cron_job_terminal", `job '${job.name}' is terminal and cannot fire`)
      }
      if (!opts.force && (job.enabled === false || job.state === "paused")) {
        return fail("hermes_cron_job_paused", HERMES_CRON_NOT_RUNNABLE_ERROR)
      }
      const claim = job.fire_claim
      if (claim !== null && claim !== undefined) {
        const claimAt = hermesCronParseIsoMs(claim.at)
        if (claimAt !== null && opts.nowMs - claimAt < HERMES_CRON_FIRE_CLAIM_TTL_SECONDS * 1000 && claimAt <= opts.nowMs + HERMES_CRON_FIRE_CLAIM_SKEW_SECONDS * 1000) {
          return fail("hermes_cron_fire_claim_live", `job '${job.name}' is already claimed by '${claim.by}' (fencing token held)`)
        }
      }
      const scheduledInstantMs = opts.manual === true ? null : hermesCronParseIsoMs(job.next_run_at)
      job.fire_claim = { at: hermesCronIso(opts.nowMs), by, token }
      if (opts.force === true && job.state === "paused") {
        job.state = "scheduled"
        job.enabled = true
        job.paused_at = null
        job.paused_reason = null
      }
      if (opts.manual !== true) delete job.pending_slot
      return succeed({ job: structuredClone(job), token, scheduledInstantMs })
    })
  }

  heartbeatFireClaim(jobId: string, token: string, nowMs: number): HermesCronResult<true> {
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === jobId)
      if (job === undefined) return fail("hermes_cron_job_not_found", `no cron job with id '${jobId}'`)
      if (job.fire_claim?.token !== token) {
        return fail("hermes_cron_fire_claim_lost", "fire claim fencing token no longer owns this job; refusing heartbeat")
      }
      job.fire_claim = { ...job.fire_claim, at: hermesCronIso(nowMs) }
      return succeed(true as const)
    })
  }

  clearFireClaim(jobId: string, token: string): HermesCronResult<true> {
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === jobId)
      if (job === undefined) return fail("hermes_cron_job_not_found", `no cron job with id '${jobId}'`)
      if (job.fire_claim?.token !== token) {
        return fail("hermes_cron_fire_claim_lost", "fire claim fencing token no longer owns this job; refusing claim clear")
      }
      delete job.fire_claim
      delete job.run_claim
      return succeed(true as const)
    })
  }

  /**
   * Advance-before-dispatch (scheduler_tick parity): stamp pending_slot with
   * the slot being taken and move next_run_at to the following occurrence,
   * persisted in one save BEFORE any execution runs.
   */
  advanceRecurringBeforeDispatch(jobId: string, nowMs: number, by: string): HermesCronResult<HermesCronJob> {
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === jobId)
      if (job === undefined) return fail("hermes_cron_job_not_found", `no cron job with id '${jobId}'`)
      if (job.schedule.kind !== "cron" && job.schedule.kind !== "interval") return succeed(structuredClone(job))
      const slot = job.next_run_at
      if (slot === null) return succeed(structuredClone(job))
      const slotMs = hermesCronParseIsoMs(slot)
      const computed = computeHermesCronNextRunMs(job.schedule, {
        baseMs: slotMs ?? nowMs,
        timezone: this.jobTimezone(job),
      })
      if (!computed.ok) return computed
      job.pending_slot = { scheduled_at: slot, at: hermesCronIso(nowMs), by }
      job.next_run_at = computed.value !== null ? hermesCronIso(computed.value) : null
      job.last_dispatch = {
        scheduled_at: slot,
        dispatched_at: hermesCronIso(nowMs),
        lateness_seconds: slotMs !== null ? Math.max(0, Math.round((nowMs - slotMs) / 1000)) : 0,
        kind: "on_time",
      }
      return succeed(structuredClone(job))
    })
  }

  /** mark_job_run parity: fenced terminal bookkeeping. */
  markJobRun(
    jobId: string,
    token: string,
    opts: {
      nowMs: number
      status: "completed" | "error"
      error?: string
      manual?: boolean
      countRepeat?: boolean
    },
  ): HermesCronResult<HermesCronJob> {
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === jobId)
      if (job === undefined) return fail("hermes_cron_job_not_found", `no cron job with id '${jobId}'`)
      if (job.fire_claim?.token !== token) {
        return fail("hermes_cron_fire_claim_lost", "fire claim fencing token no longer owns this job; terminal write refused")
      }
      delete job.fire_claim
      delete job.run_claim
      delete job.pending_slot
      job.last_run_at = hermesCronIso(opts.nowMs)
      job.last_status = opts.status
      job.last_error = opts.error ?? null
      if (opts.status === "error") {
        job.failure_streak = (job.failure_streak ?? 0) + 1
        job.last_failure = { at: hermesCronIso(opts.nowMs), detail: String(opts.error ?? "error").slice(0, 500) }
      } else {
        job.failure_streak = 0
      }
      const countRepeat = opts.countRepeat ?? opts.manual !== true
      if (countRepeat) job.repeat.completed = (job.repeat.completed ?? 0) + 1
      const exhausted = job.repeat.times !== null && job.repeat.times !== undefined && job.repeat.completed >= job.repeat.times
      if (exhausted) {
        job.state = job.schedule.kind === "once" ? "completed" : "completed"
        job.next_run_at = null
        if (job.schedule.kind === "once") job.enabled = false
      } else if (opts.manual !== true) {
        const computed = computeHermesCronNextRunMs(job.schedule, {
          baseMs: opts.nowMs,
          timezone: this.jobTimezone(job),
          lastRunMs: hermesCronParseIsoMs(job.last_run_at),
        })
        if (!computed.ok) return computed
        job.next_run_at = computed.value !== null ? hermesCronIso(computed.value) : null
        if (job.next_run_at === null && job.schedule.kind === "once") {
          job.state = "completed"
          job.enabled = false
        } else if (job.state !== "paused") {
          job.state = "scheduled"
        }
      }
      return succeed(structuredClone(job))
    })
  }

  /** Direct field patch under the lock (due-scan repairs, engine fast-forward). */
  patchJob(jobId: string, patch: Partial<HermesCronJob>): HermesCronResult<HermesCronJob> {
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === jobId)
      if (job === undefined) return fail("hermes_cron_job_not_found", `no cron job with id '${jobId}'`)
      Object.assign(job, patch)
      return succeed(structuredClone(job))
    })
  }

  removeJobById(jobId: string): HermesCronResult<true> {
    return this.mutate((jobs) => {
      const index = jobs.findIndex((j) => j.id === jobId)
      if (index === -1) return succeed(true as const)
      jobs.splice(index, 1)
      return succeed(true as const)
    })
  }

  recordTickerHeartbeat(success: boolean, nowMs: number): void {
    try {
      this.ensureDirs()
      atomicWriteHermesCronText(join(this.cronDir, "ticker_heartbeat"), `${nowMs / 1000} ${process.pid}`)
      if (success) {
        atomicWriteHermesCronText(join(this.cronDir, "ticker_last_success"), `${nowMs / 1000}`)
      }
    } catch (error) {
      void (error instanceof Error ? error.message : String(error))
    }
  }

  tickerHeartbeatMs(): number | null {
    try {
      const raw = readFileSync(join(this.cronDir, "ticker_heartbeat"), "utf8").trim()
      const seconds = Number(raw.split(/\s+/)[0])
      return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null
    } catch (error) {
      void (error instanceof Error ? error.message : String(error))
      return null
    }
  }

  tickerLastSuccessMs(): number | null {
    try {
      const raw = readFileSync(join(this.cronDir, "ticker_last_success"), "utf8").trim()
      const seconds = Number(raw)
      return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null
    } catch (error) {
      void (error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /** Per-job run output files (cron/output/<job>/<timestamp>.md), retention 50. */
  saveJobOutput(jobId: string, text: string, nowMs: number): string {
    const dir = join(this.cronDir, "output", jobId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, `${new Date(nowMs).toISOString().replace(/[:.]/g, "-")}.md`)
    atomicWriteHermesCronText(path, text)
    try {
      const entries = readdirSorted(dir)
      const excess = entries.length - 50
      for (let i = 0; i < excess; i += 1) {
        rmSync(join(dir, entries[i]!), { force: true })
      }
    } catch (error) {
      void (error instanceof Error ? error.message : String(error))
    }
    return path
  }

  latestJobOutput(jobId: string): string | null {
    const dir = join(this.cronDir, "output", jobId)
    try {
      const entries = readdirSorted(dir)
      if (entries.length === 0) return null
      return readFileSync(join(dir, entries[entries.length - 1]!), "utf8")
    } catch (error) {
      void (error instanceof Error ? error.message : String(error))
      return null
    }
  }
}

function readdirSorted(dir: string): string[] {
  return readdirSync(dir).sort()
}

export function parseHermesCronStoreConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export interface HermesCronStoreFeatureDeps extends HermesCronStoreOpts {
  profileHome?: string
  dataDir?: string
  profileName?: string
}

/**
 * hermes-cron-store microlith (services-only, zero tools this wave).
 * Provides `hermes-cron-store`: the per-profile jobs.json store. The W5
 * cronjob_manage shell is backed by the hermes-cron-engine service, which
 * drives this store.
 */
export function createHermesCronStoreFeature(deps: HermesCronStoreFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-cron-store",
    apiVersion: 1,
    provides: ["hermes-cron-store"],
    configSchema: { parse: parseHermesCronStoreConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const home = deps.profileHome ?? join(ctx.paths.dataDir, "hermes")
      const store = new HermesCronStore(home, deps)
      ctx.services.set("hermes-cron-store", store)
      ctx.log("hermes-cron-store ready", { profileHome: home })
      return {}
    },
  })
}
