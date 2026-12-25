// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` cron/scheduler_tick.py (tick admission,
// advance-before-dispatch), cron/scheduler.py (fire pipeline, overlap skip
// keyed (home, job)), cron/missed_runs.py + cron/occurrences.py (missed
// policy, pending_slot restore-once, occurrence dedup), cron/executions.py
// (audit ledger), cron/scheduler_provider.py (trigger-axis provider ABC +
// Chronos interface), cron/monitor.py (hash-suppressed change detection),
// cron/incidents.py (signature-deduped incidents), cron/store_health.py
// (degraded store windows), cron/bot_chat_legacy.py (park-and-drain),
// cron/notepad.py (per-job KV), cron/cancellation.py (per-execution cancel
// markers), cron/extra_fire.py (manual extra fires), cron/quota_hold.py +
// cron/unreachable_retry.py (transient recovery ladders), cron/dispatch_hold.py
// (held-tick stamps). W7 rows H418-H442, H449-H454, H485, H491.
// This module owns no timers and never touches the network or a process
// table: time arrives as nowMs, firing goes through the injected
// `runTurn` dep, script lines through `runCronScript`, monitor sources
// through `fetchCronMonitorSource`, and delivery through
// `deliverCronResult`. Absent deps refuse by exact name BEFORE any
// occurrence is advanced, so a missing lane can never lose a slot.

import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { scanForThreats } from "./hermes-memory-layers.ts"
import {
  atomicWriteHermesCronJson,
  classifyHermesCronDispatchLateness,
  computeHermesCronGraceSeconds,
  computeHermesCronNextRunMs,
  HERMES_CRON_FIRE_CLAIM_TTL_SECONDS,
  HERMES_CRON_LATE_TOLERANCE_SECONDS,
  HERMES_CRON_MAX_COUNTED_SLOTS,
  HERMES_CRON_ONESHOT_GRACE_SECONDS,
  hermesCronIso,
  hermesCronParseIsoMs,
  hermesCronSchedulePeriodSeconds,
  hermesCronSpreadOffsetSeconds,
  type HermesCronJob,
  type HermesCronResult,
  type HermesCronSchedule,
  HermesCronStore,
} from "./hermes-cron-store.ts"

function fail<T>(code: string, error: string, missingDep?: string): HermesCronResult<T> {
  return {
    ok: false,
    code,
    error: `${code}: ${error}`,
    ...(missingDep !== undefined ? { missingDep } : {}),
  }
}
function succeed<T>(value: T): HermesCronResult<T> {
  return { ok: true, value }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// Injected deps (exact names; refusals name them verbatim)
// ---------------------------------------------------------------------------

export interface HermesCronTurnInput {
  job: HermesCronJob
  prompt: string
  sessionId: string
  executionId: string
  scheduledInstantMs: number | null
  extraSlot: boolean
  signal: AbortSignal
  inactivityTimeoutSeconds: number
  isCancelled: () => boolean
}
export interface HermesCronTurnResult {
  status: "completed" | "error"
  output?: string
  summary?: string
  error?: string
  toolsUsed?: number
  unreachable?: boolean
}
export type HermesCronTurnRunner = (input: HermesCronTurnInput) => Promise<HermesCronTurnResult>

export interface HermesCronScriptInput {
  job: HermesCronJob
  script: string
  workdir: string | null
  executionId: string
}
export interface HermesCronScriptResult {
  stdout: string
  exitCode?: number
  error?: string
}
export type HermesCronScriptRunner = (input: HermesCronScriptInput) => Promise<HermesCronScriptResult>

export interface HermesCronDeliveryInput {
  job: HermesCronJob
  executionId: string
  output: string
  targets: HermesCronDeliveryTarget[]
  failure: boolean
  inbox: HermesCronInboxFiling | null
}
export type HermesCronDeliveryDep = (input: HermesCronDeliveryInput) => Promise<{ ok: boolean; error?: string } | void>

export interface HermesChronosArmInput {
  jobId: string
  scheduledInstantMs: number
  schedule: HermesCronSchedule
  timezone: string
}
/** Chronos transport seam (S4-E11): NAS arms one external one-shot per job. */
export interface HermesChronosTransport {
  isConfigured: () => boolean
  arm: (input: HermesChronosArmInput) => Promise<void>
  cancel: (jobId: string) => Promise<void>
  /** Inbound fire tokens verify here; a null verdict refuses the fire. */
  verifyFire: (token: unknown) => boolean
}

export interface HermesCronEngineDeps {
  store: HermesCronStore
  runTurn?: HermesCronTurnRunner
  runCronScript?: HermesCronScriptRunner
  deliverCronResult?: HermesCronDeliveryDep
  /** Monitor source bytes (script output or fetched URL body), injected so no network lives here. */
  fetchCronMonitorSource?: (input: { job: HermesCronJob; source: string }) => Promise<string>
  chronosTransport?: HermesChronosTransport
  /** Dispatch hold (gateway drain): while false, the tick leaves due jobs untouched. */
  canDispatch?: () => boolean
  holdUntilMs?: number
  defaultCatchUp?: boolean
  inactivityTimeoutSeconds?: number
  retryUnreachable?: boolean
  failureRepeatAlertHours?: number
  ownerId?: string
  executionIdGen?: () => string
  /** Bot Chat legacy drain lane; absent leaves parked records untouched. */
  deliverBotChat?: (input: { record: HermesBotChatPendingRecord }) => Promise<{ ok: boolean; error?: string }>
  warn?: (message: string, meta?: Record<string, unknown>) => void
}

export const HERMES_CRON_DELIVERY_DEP = "deliverCronResult" as const
export const HERMES_CRON_TURN_DEP = "runTurn" as const
export const HERMES_CRON_SCRIPT_DEP = "runCronScript" as const
export const HERMES_CRON_MONITOR_DEP = "fetchCronMonitorSource" as const
export const HERMES_CRON_CHRONOS_DEP = "chronosTransport" as const

// ---------------------------------------------------------------------------
// Execution ledger (E01): claimed/running/completed/failed/unknown/
// cancelled/missed/no_change rows, terminal status immutable.
// ---------------------------------------------------------------------------

export type HermesCronExecutionStatus =
  | "claimed" | "running" | "completed" | "failed" | "unknown" | "cancelled" | "missed" | "no_change"

export interface HermesCronExecution {
  execution_id: string
  job_id: string
  status: HermesCronExecutionStatus
  scheduled_instant: string | null
  created_at: string
  updated_at: string
  by: string
  extra_slot: boolean
  error: string | null
  output_preview: string | null
  lateness_kind: string | null
}

export function hermesCronExecutionsPath(store: HermesCronStore): string {
  return join(store.cronDir, "executions.json")
}

export function listHermesCronExecutions(store: HermesCronStore): HermesCronExecution[] {
  const path = hermesCronExecutionsPath(store)
  if (!existsSync(path)) return []
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isRecord) as unknown as HermesCronExecution[]
  } catch (error) {
    void errText(error)
    return []
  }
}

function saveHermesCronExecutions(store: HermesCronStore, rows: HermesCronExecution[]): void {
  atomicWriteHermesCronJson(hermesCronExecutionsPath(store), rows)
}

export function recordHermesCronExecution(
  store: HermesCronStore,
  row: Omit<HermesCronExecution, "created_at" | "updated_at">,
  nowMs: number,
): HermesCronExecution {
  const rows = listHermesCronExecutions(store)
  const full: HermesCronExecution = { ...row, created_at: hermesCronIso(nowMs), updated_at: hermesCronIso(nowMs) }
  rows.push(full)
  saveHermesCronExecutions(store, rows)
  return full
}

const TERMINAL_EXECUTION = new Set(["completed", "failed", "unknown", "cancelled", "missed", "no_change"])

/** Terminal rows are immutable: a second finish refuses instead of rewriting history. */
export function finishHermesCronExecution(
  store: HermesCronStore,
  executionId: string,
  status: HermesCronExecutionStatus,
  detail: { error?: string; output?: string },
  nowMs: number,
): HermesCronResult<HermesCronExecution> {
  const rows = listHermesCronExecutions(store)
  const row = rows.find((r) => r.execution_id === executionId)
  if (row === undefined) return fail("hermes_cron_execution_not_found", `no execution '${executionId}'`)
  if (TERMINAL_EXECUTION.has(row.status)) {
    return fail("hermes_cron_execution_terminal", `execution '${executionId}' is already terminal ('${row.status}'); terminal rows are immutable`)
  }
  row.status = status
  row.error = detail.error ?? null
  row.output_preview = detail.output !== undefined ? detail.output.slice(0, 280) : null
  row.updated_at = hermesCronIso(nowMs)
  saveHermesCronExecutions(store, rows)
  return succeed(row)
}

export function hermesCronOccurrenceState(
  store: HermesCronStore,
  jobId: string,
  scheduledInstantMs: number | null,
): HermesCronExecution | undefined {
  if (scheduledInstantMs === null) return undefined
  const iso = hermesCronIso(scheduledInstantMs)
  return listHermesCronExecutions(store).find((r) => r.job_id === jobId && r.scheduled_instant === iso)
}

// ---------------------------------------------------------------------------
// Incidents (N02): signature-deduped, lifecycle detected/alerted/resolved/closed
// ---------------------------------------------------------------------------

export const HERMES_CRON_DEFAULT_FAILURE_REPEAT_ALERT_HOURS = 6

export interface HermesCronIncident {
  incident_id: string
  job_id: string
  signature: string
  failure_type: string
  state: "detected" | "alerted" | "resolved" | "closed"
  first_at: string
  last_at: string
  alerted_at: string | null
  occurrences: number
  detail: string
}

export function hermesCronIncidentSignature(jobId: string, errorText: string): string {
  const masked = errorText.replace(/\d+(\.\d+)?\s*(ms|s|sec|seconds|m|min|minutes)\b/gi, "<dur>").replace(/\s+/g, " ").trim().slice(0, 200)
  return createHash("sha256").update(`${jobId}|${masked}`).digest("hex").slice(0, 16)
}

export function classifyHermesCronFailure(errorText: string, lane?: string): string {
  if (lane === "delivery") return "delivery"
  const text = errorText.toLowerCase()
  if (/rate.?limit|429|quota|retry after/.test(text)) return "rate_limit"
  if (/timed? ?out|timeout|deadline/.test(text)) return "timeout"
  if (/401|403|unauthor|invalid (api )?key|credential|auth/.test(text)) return "auth"
  if (/script|exit code|no such file/.test(text)) return "script"
  if (/config|invalid schedule|timezone/.test(text)) return "config"
  if (/deliver|target|platform/.test(text)) return "delivery"
  return "agent"
}

export function listHermesCronIncidents(store: HermesCronStore): HermesCronIncident[] {
  const path = join(store.cronDir, "incidents.json")
  if (!existsSync(path)) return []
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
    return Array.isArray(parsed) ? (parsed.filter(isRecord) as unknown as HermesCronIncident[]) : []
  } catch (error) {
    void errText(error)
    return []
  }
}

function saveHermesCronIncidents(store: HermesCronStore, rows: HermesCronIncident[]): void {
  atomicWriteHermesCronJson(join(store.cronDir, "incidents.json"), rows)
}

/**
 * Upsert one failure into its incident. `alerted` is set only when the
 * caller confirms a ping reached the operator (deps.alertDelivered) or
 * the repeat-alert window has passed; repeats inside the window withhold.
 */
export function recordHermesCronIncident(
  store: HermesCronStore,
  input: { jobId: string; errorText: string; lane?: string; nowMs: number; alertDelivered?: boolean; repeatAlertHours?: number },
): HermesCronIncident {
  const rows = listHermesCronIncidents(store)
  const signature = hermesCronIncidentSignature(input.jobId, input.errorText)
  const existing = rows.find((r) => r.job_id === input.jobId && r.signature === signature && r.state !== "closed")
  const nowIso = hermesCronIso(input.nowMs)
  const repeatMs = (input.repeatAlertHours ?? HERMES_CRON_DEFAULT_FAILURE_REPEAT_ALERT_HOURS) * 3_600_000
  if (existing === undefined) {
    const created: HermesCronIncident = {
      incident_id: randomBytes(6).toString("hex"),
      job_id: input.jobId,
      signature,
      failure_type: classifyHermesCronFailure(input.errorText, input.lane),
      state: input.alertDelivered === true ? "alerted" : "detected",
      first_at: nowIso,
      last_at: nowIso,
      alerted_at: input.alertDelivered === true ? nowIso : null,
      occurrences: 1,
      detail: input.errorText.slice(0, 500),
    }
    rows.push(created)
    saveHermesCronIncidents(store, rows)
    return created
  }
  existing.occurrences += 1
  existing.last_at = nowIso
  existing.detail = input.errorText.slice(0, 500)
  if (existing.state === "resolved") existing.state = "detected"
  const alertedMs = existing.alerted_at !== null ? hermesCronParseIsoMs(existing.alerted_at) : null
  const firstMs = hermesCronParseIsoMs(existing.first_at) ?? input.nowMs
  if (input.alertDelivered === true || (alertedMs !== null && input.nowMs - alertedMs >= repeatMs) || (existing.state === "detected" && alertedMs === null && input.nowMs - firstMs >= repeatMs)) {
    existing.state = "alerted"
    existing.alerted_at = nowIso
  }
  saveHermesCronIncidents(store, rows)
  return existing
}

export function resolveHermesCronIncidentsForJob(store: HermesCronStore, jobId: string, nowMs: number): number {
  void nowMs
  const rows = listHermesCronIncidents(store)
  let count = 0
  for (const row of rows) {
    if (row.job_id === jobId && (row.state === "detected" || row.state === "alerted")) {
      row.state = "resolved"
      count += 1
    }
  }
  if (count > 0) saveHermesCronIncidents(store, rows)
  return count
}

export function closeHermesCronIncident(store: HermesCronStore, incidentId: string): HermesCronResult<HermesCronIncident> {
  const rows = listHermesCronIncidents(store)
  const row = rows.find((r) => r.incident_id === incidentId)
  if (row === undefined) return fail("hermes_cron_incident_not_found", `no incident '${incidentId}'`)
  row.state = "closed"
  saveHermesCronIncidents(store, rows)
  return succeed(row)
}

// ---------------------------------------------------------------------------
// Store health (N03), Bot Chat legacy lane (N04), notepad (N05), health (N06)
// ---------------------------------------------------------------------------

export interface HermesCronStoreHealth {
  degraded: boolean
  outage_since: string | null
  outage_until: string | null
  transitions: number
}

export function hermesCronStoreHealthPath(store: HermesCronStore): string {
  return join(store.cronDir, "store_health.json")
}

export function readHermesCronStoreHealth(store: HermesCronStore): HermesCronStoreHealth {
  const path = hermesCronStoreHealthPath(store)
  if (!existsSync(path)) return { degraded: false, outage_since: null, outage_until: null, transitions: 0 }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as HermesCronStoreHealth
    return {
      degraded: parsed.degraded === true,
      outage_since: typeof parsed.outage_since === "string" ? parsed.outage_since : null,
      outage_until: typeof parsed.outage_until === "string" ? parsed.outage_until : null,
      transitions: typeof parsed.transitions === "number" ? parsed.transitions : 0,
    }
  } catch (error) {
    void errText(error)
    return { degraded: false, outage_since: null, outage_until: null, transitions: 0 }
  }
}

/** One degraded transition per outage (never a warning per tick); recovery closes the window. */
export function recordHermesCronStoreHealth(store: HermesCronStore, healthy: boolean, nowMs: number): HermesCronStoreHealth {
  const current = readHermesCronStoreHealth(store)
  if (!healthy && !current.degraded) {
    const next: HermesCronStoreHealth = { degraded: true, outage_since: hermesCronIso(nowMs), outage_until: null, transitions: current.transitions + 1 }
    atomicWriteHermesCronJson(hermesCronStoreHealthPath(store), next)
    return next
  }
  if (healthy && current.degraded) {
    const next: HermesCronStoreHealth = { ...current, degraded: false, outage_until: hermesCronIso(nowMs) }
    atomicWriteHermesCronJson(hermesCronStoreHealthPath(store), next)
    return next
  }
  return current
}

export function hermesCronOutageCovers(store: HermesCronStore, instantMs: number): boolean {
  const health = readHermesCronStoreHealth(store)
  if (health.outage_since === null) return false
  const since = hermesCronParseIsoMs(health.outage_since)
  const until = health.outage_until !== null ? hermesCronParseIsoMs(health.outage_until) : null
  if (since === null) return false
  return instantMs >= since && (until === null || instantMs <= until)
}

export interface HermesBotChatPendingRecord {
  record_id: string
  job_id: string
  target: string
  output: string
  parked_at: string
  status: "parked" | "claimed" | "delivered" | "refused"
  refusals: number
  next_retry_at: string | null
}

export function parkHermesBotChatOutput(
  store: HermesCronStore,
  input: { jobId: string; target: string; output: string; nowMs: number },
): HermesBotChatPendingRecord {
  const dir = join(store.cronDir, "bot_chat_pending")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const record: HermesBotChatPendingRecord = {
    record_id: randomBytes(6).toString("hex"),
    job_id: input.jobId,
    target: input.target,
    output: input.output,
    parked_at: hermesCronIso(input.nowMs),
    status: "parked",
    refusals: 0,
    next_retry_at: null,
  }
  atomicWriteHermesCronJson(join(dir, `${record.record_id}.json`), record)
  return record
}

function listBotChatRecords(store: HermesCronStore): HermesBotChatPendingRecord[] {
  const dir = join(store.cronDir, "bot_chat_pending")
  if (!existsSync(dir)) return []
  try {
    const out: HermesBotChatPendingRecord[] = []
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".json")) continue
      try {
        out.push(JSON.parse(readFileSync(join(dir, name), "utf8")) as HermesBotChatPendingRecord)
      } catch (error) {
        void errText(error)
      }
    }
    return out
  } catch (error) {
    void errText(error)
    return []
  }
}

function saveBotChatRecord(store: HermesCronStore, record: HermesBotChatPendingRecord): void {
  atomicWriteHermesCronJson(join(store.cronDir, "bot_chat_pending", `${record.record_id}.json`), record)
}

/**
 * Drain parked Bot Chat outputs. Records are never deleted; `claimed`
 * records are never resent; definite refusals spend a bounded budget
 * (3 refusals, backoff to 15m) and then stay parked as terminal evidence.
 */
export async function drainHermesBotChatPending(
  store: HermesCronStore,
  deps: { deliverBotChat?: HermesCronEngineDeps["deliverBotChat"]; nowMs: number },
): Promise<{ delivered: string[]; refused: string[]; skipped: string[] }> {
  const delivered: string[] = []
  const refused: string[] = []
  const skipped: string[] = []
  if (deps.deliverBotChat === undefined) {
    return { delivered, refused, skipped: listBotChatRecords(store).filter((r) => r.status === "parked").map((r) => r.record_id) }
  }
  for (const record of listBotChatRecords(store)) {
    if (record.status === "claimed" || record.status === "delivered") {
      skipped.push(record.record_id)
      continue
    }
    if (record.next_retry_at !== null) {
      const retryMs = hermesCronParseIsoMs(record.next_retry_at)
      if (retryMs !== null && retryMs > deps.nowMs) {
        skipped.push(record.record_id)
        continue
      }
    }
    record.status = "claimed"
    saveBotChatRecord(store, record)
    const outcome = await deps.deliverBotChat({ record })
    if (outcome.ok) {
      record.status = "delivered"
      delivered.push(record.record_id)
    } else {
      record.refusals += 1
      record.status = record.refusals >= 3 ? "refused" : "parked"
      const backoffMs = Math.min(60_000 * 2 ** (record.refusals - 1), 15 * 60_000)
      record.next_retry_at = hermesCronIso(deps.nowMs + backoffMs)
      refused.push(record.record_id)
    }
    saveBotChatRecord(store, record)
  }
  return { delivered, refused, skipped }
}

// Per-job notepad (N05): durable KV beside the store, size-capped per job.
export const HERMES_CRON_NOTEPAD_MAX_KEYS_PER_JOB = 64
export const HERMES_CRON_NOTEPAD_MAX_BYTES_PER_JOB = 16_384

function notepadPath(store: HermesCronStore): string {
  return join(store.cronDir, "notepad.json")
}
function readNotepad(store: HermesCronStore): Record<string, Record<string, string>> {
  const path = notepadPath(store)
  if (!existsSync(path)) return {}
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
    return isRecord(parsed) ? (parsed as Record<string, Record<string, string>>) : {}
  } catch (error) {
    void errText(error)
    return {}
  }
}

export function setHermesCronNotepadEntry(
  store: HermesCronStore,
  jobId: string,
  key: string,
  value: string,
): HermesCronResult<Record<string, string>> {
  const all = readNotepad(store)
  const jobNotes = all[jobId] ?? {}
  jobNotes[key] = value
  if (Object.keys(jobNotes).length > HERMES_CRON_NOTEPAD_MAX_KEYS_PER_JOB) {
    return fail("hermes_cron_notepad_full", `notepad for job '${jobId}' already holds ${HERMES_CRON_NOTEPAD_MAX_KEYS_PER_JOB} keys`)
  }
  if (new TextEncoder().encode(JSON.stringify(jobNotes)).byteLength > HERMES_CRON_NOTEPAD_MAX_BYTES_PER_JOB) {
    return fail("hermes_cron_notepad_full", `notepad entry would exceed the ${HERMES_CRON_NOTEPAD_MAX_BYTES_PER_JOB}-byte per-job cap`)
  }
  all[jobId] = jobNotes
  atomicWriteHermesCronJson(notepadPath(store), all)
  return succeed(jobNotes)
}

export function getHermesCronNotepad(store: HermesCronStore, jobId: string): Record<string, string> {
  return readNotepad(store)[jobId] ?? {}
}

/** Empty notepad renders "" (no prompt section), matching the source contract. */
export function renderHermesCronNotepadSection(store: HermesCronStore, jobId: string): string {
  const notes = getHermesCronNotepad(store, jobId)
  const keys = Object.keys(notes).sort()
  if (keys.length === 0) return ""
  const lines = keys.map((k) => `- ${k}: ${notes[k]}`)
  return `[cron notepad for this job]\n${lines.join("\n")}`
}

export interface HermesCronHealth {
  ticker_heartbeat_ms: number | null
  ticker_last_success_ms: number | null
  store: HermesCronStoreHealth
  open_incidents: number
  executions: number
  missed_executions: number
  jobs: number
  next_due_ms: number | null
}

export function hermesCronHealth(store: HermesCronStore, nowMs: number): HermesCronHealth {
  void nowMs
  const jobsResult = store.listJobs(true)
  const jobs = jobsResult.ok ? jobsResult.value : []
  const executions = listHermesCronExecutions(store)
  let nextDue: number | null = null
  for (const job of jobs) {
    const due = hermesCronParseIsoMs(job.next_run_at)
    if (due !== null && job.enabled !== false && (nextDue === null || due < nextDue)) nextDue = due
  }
  return {
    ticker_heartbeat_ms: store.tickerHeartbeatMs(),
    ticker_last_success_ms: store.tickerLastSuccessMs(),
    store: readHermesCronStoreHealth(store),
    open_incidents: listHermesCronIncidents(store).filter((i) => i.state === "detected" || i.state === "alerted").length,
    executions: executions.length,
    missed_executions: executions.filter((e) => e.status === "missed").length,
    jobs: jobs.length,
    next_due_ms: nextDue,
  }
}

// ---------------------------------------------------------------------------
// Delivery addressing (E08) + inbox (E10)
// ---------------------------------------------------------------------------

export interface HermesCronDeliveryTarget {
  kind: string
  platform?: string
  chat_id?: string
  thread_id?: string
  profile?: string
  room_id?: string
  raw: string
}

export function resolveHermesCronDeliveryTargets(job: HermesCronJob): HermesCronDeliveryTarget[] {
  const deliver = (job.deliver ?? "").trim()
  const grammar = deliver === "" ? (job.origin ? "origin" : "local") : deliver
  const seen = new Set<string>()
  const out: HermesCronDeliveryTarget[] = []
  const push = (target: HermesCronDeliveryTarget): void => {
    const key = JSON.stringify(target)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(target)
    }
  }
  for (const pieceRaw of grammar.split(",")) {
    const piece = pieceRaw.trim()
    if (piece === "") continue
    if (piece === "local") {
      push({ kind: "local", raw: piece })
    } else if (piece === "origin") {
      if (job.origin && typeof job.origin["platform"] === "string") {
        push({
          kind: "origin",
          platform: job.origin["platform"] as string,
          ...(typeof job.origin["chat_id"] === "string" ? { chat_id: job.origin["chat_id"] as string } : {}),
          ...(typeof job.origin["thread_id"] === "string" ? { thread_id: job.origin["thread_id"] as string } : {}),
          raw: piece,
        })
      } else {
        push({ kind: "local", raw: piece })
      }
    } else if (piece === "inbox") {
      push({ kind: "inbox", raw: piece })
    } else if (piece === "all") {
      push({ kind: "all", raw: piece })
    } else if (piece.startsWith("room:")) {
      const rest = piece.slice("room:".length)
      const [roomId, profile] = rest.split("@")
      push({ kind: "room", room_id: roomId, ...(profile ? { profile } : {}), raw: piece })
    } else if (piece.startsWith("bot-chat")) {
      const profile = piece.includes(":") ? piece.slice("bot-chat:".length) : undefined
      push({ kind: "bot-chat", ...(profile ? { profile } : {}), raw: piece })
    } else if (piece.includes(":")) {
      const [platform, chatId, threadId] = piece.split(":")
      push({
        kind: "explicit",
        platform,
        ...(chatId ? { chat_id: chatId } : {}),
        ...(threadId ? { thread_id: threadId } : {}),
        raw: piece,
      })
    } else {
      push({ kind: "home", platform: piece, raw: piece })
    }
  }
  return out.length > 0 ? out : [{ kind: "local", raw: "local" }]
}

export interface HermesCronInboxFiling {
  job_id: string
  job_name: string
  delivered_at: string
  preview: string
}

export function fileHermesCronInbox(store: HermesCronStore, job: HermesCronJob, output: string, nowMs: number): HermesCronInboxFiling {
  const filing: HermesCronInboxFiling = {
    job_id: job.id,
    job_name: job.name ?? job.id,
    delivered_at: hermesCronIso(nowMs),
    preview: output.slice(0, 280),
  }
  const dir = join(store.cronDir, "inbox")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  atomicWriteHermesCronJson(join(dir, `${job.id}.json`), filing)
  return filing
}

// ---------------------------------------------------------------------------
// Prompt assembly (E03) + monitor gate (N01)
// ---------------------------------------------------------------------------

export function clipHermesCronContext(text: string, cap = 8000): string {
  if (text.length <= cap) return text
  const head = Math.floor(cap * 0.6)
  const tail = cap - head
  return `${text.slice(0, head)}\n[... clipped ...]\n${text.slice(text.length - tail)}`
}

export function assembleHermesCronPrompt(
  store: HermesCronStore,
  job: HermesCronJob,
  extra: { extraPrompt?: string; scriptStdout?: string; monitorBlock?: string },
): string {
  const sections: string[] = []
  if (job.prompt && job.prompt.trim() !== "") sections.push(job.prompt.trim())
  if (extra.scriptStdout !== undefined && extra.scriptStdout.trim() !== "") {
    sections.push(`[pre-run script output]\n${extra.scriptStdout}`)
  }
  if (extra.monitorBlock !== undefined && extra.monitorBlock !== "") sections.push(extra.monitorBlock)
  const contextFrom = job.context_from ?? []
  for (const ref of contextFrom) {
    const targetId = ref === "self" ? job.id : ref
    const latest = store.latestJobOutput(targetId)
    if (latest !== null && latest.trim() !== "") {
      sections.push(`[context from ${ref}]\n${clipHermesCronContext(latest)}`)
    }
  }
  const notepad = renderHermesCronNotepadSection(store, job.id)
  if (notepad !== "") sections.push(notepad)
  if (extra.extraPrompt !== undefined && extra.extraPrompt.trim() !== "") sections.push(extra.extraPrompt.trim())
  if (job.skills && job.skills.length > 0) sections.push(`[skills to load first] ${job.skills.join(", ")}`)
  return sections.join("\n\n")
}

export function hermesCronMonitorBlock(previousOutput: string | null, currentOutput: string): string {
  const clippedCurrent = clipHermesCronContext(currentOutput, 8000)
  const diffSource = previousOutput ?? ""
  const clippedDiff = diffSource.slice(0, 4000)
  if (clippedDiff === clippedCurrent.slice(0, 4000)) {
    return `MONITOR CHANGE DETECTED\n--- current output (first 8000 chars) ---\n${clippedCurrent}`
  }
  return `MONITOR CHANGE DETECTED\n--- previous output (first 4000 chars) ---\n${clippedDiff}\n--- current output (first 8000 chars) ---\n${clippedCurrent}`
}

export function hashHermesCronMonitorOutput(output: string): string {
  return createHash("sha256").update(output, "utf8").digest("hex")
}

// ---------------------------------------------------------------------------
// Cancellation markers (E06): per-execution files in <cron>/cancels/
// ---------------------------------------------------------------------------

export function hermesCronCancelMarkerPath(store: HermesCronStore, executionId: string): string {
  return join(store.cronDir, "cancels", `${executionId}.cancel`)
}

export function requestHermesCronCancellation(store: HermesCronStore, executionId: string, reason: string): boolean {
  const existing = hermesCronCancelMarkerPath(store, executionId)
  if (existsSync(existing)) return false // first reason wins
  mkdirSync(join(store.cronDir, "cancels"), { recursive: true, mode: 0o700 })
  writeFileSync(existing, reason, { encoding: "utf8", mode: 0o600, flag: "wx" })
  return true
}

export function hermesCronCancellationRequested(store: HermesCronStore, executionId: string): string | null {
  const path = hermesCronCancelMarkerPath(store, executionId)
  if (!existsSync(path)) return null
  try {
    return readFileSync(path, "utf8") || "cancelled"
  } catch (error) {
    void errText(error)
    return "cancelled"
  }
}

// ---------------------------------------------------------------------------
// Pure helpers: grace, jitter hold, quota hold, unreachable ladder
// ---------------------------------------------------------------------------

export const HERMES_CRON_UNREACHABLE_LADDER_MINUTES = [5, 15, 30] as const
export const HERMES_CRON_UNREACHABLE_STORAGE_BUSY_SECONDS = [60, 300] as const

export function hermesCronGraceForJob(job: HermesCronJob, store: HermesCronStore, slotMs: number): number {
  const tz = store.jobTimezone(job)
  const period = hermesCronSchedulePeriodSeconds(job.schedule, slotMs, tz)
  return computeHermesCronGraceSeconds(job.schedule, job.grace_minutes ?? null, period)
}

export function parseHermesCronQuotaRetrySeconds(errorText: string): number | null {
  const match = /retry after (\d+)s/i.exec(errorText)
  return match !== null ? Number(match[1]) : null
}

/** Quota hold (S12): park next_run_at at the recovery boundary plus 60s slack. */
export function applyHermesCronQuotaHold(store: HermesCronStore, jobId: string, retryAfterSeconds: number, nowMs: number): HermesCronResult<HermesCronJob> {
  const until = hermesCronIso(nowMs + retryAfterSeconds * 1000 + 60_000)
  return store.patchJob(jobId, { quota_hold_until: until, next_run_at: until })
}

export function nextHermesCronUnreachableRetryMs(attempt: number, storageBusy: boolean, nowMs: number): number | null {
  if (storageBusy) {
    const step = HERMES_CRON_UNREACHABLE_STORAGE_BUSY_SECONDS[attempt]
    return step !== undefined ? nowMs + step * 1000 : null
  }
  const step = HERMES_CRON_UNREACHABLE_LADDER_MINUTES[attempt]
  return step !== undefined ? nowMs + step * 60_000 : null
}

export function resolveHermesCronInactivityTimeoutSeconds(deps: HermesCronEngineDeps): number {
  // 0 in the source means unlimited; the host runner owns enforcement.
  return deps.inactivityTimeoutSeconds ?? 600
}

// ---------------------------------------------------------------------------
// The tick driver (S01-S14, E01-E11)
// ---------------------------------------------------------------------------

export interface HermesCronTickEntry {
  job_id: string
  action: "fired" | "skipped" | "missed" | "catch_up" | "retired" | "no_change" | "error"
  code?: string
  reason?: string
  execution_id?: string
  scheduled_at?: string | null
  missed_count?: number
}

export interface HermesCronTickResult {
  ok: boolean
  now_ms: number
  entries: HermesCronTickEntry[]
  fired: number
  health: HermesCronHealth
}

interface ActiveRun {
  executionId: string
  jobId: string
  controller: AbortController
  cancelReason: string | null
}

const activeRunsByStore = new Map<string, Map<string, ActiveRun>>()

function activeRunsFor(store: HermesCronStore): Map<string, ActiveRun> {
  let runs = activeRunsByStore.get(store.cronDir)
  if (runs === undefined) {
    runs = new Map()
    activeRunsByStore.set(store.cronDir, runs)
  }
  return runs
}

export function cancelActiveHermesCronRun(store: HermesCronStore, executionId: string, reason: string): boolean {
  requestHermesCronCancellation(store, executionId, reason)
  const run = activeRunsFor(store).get(executionId)
  if (run === undefined) return false
  run.cancelReason = reason
  run.controller.abort()
  return true
}

export async function tickHermesCron(nowMs: number, deps: HermesCronEngineDeps): Promise<HermesCronTickResult> {
  const store = deps.store
  const entries: HermesCronTickEntry[] = []
  const owner = deps.ownerId ?? store.ownerId()
  const loaded = store.loadJobsRaw()
  if (!loaded.ok) {
    recordHermesCronStoreHealth(store, false, nowMs)
    return { ok: false, now_ms: nowMs, entries: [{ job_id: "*", action: "error", code: loaded.code, reason: loaded.error }], fired: 0, health: hermesCronHealth(store, nowMs) }
  }
  recordHermesCronStoreHealth(store, true, nowMs)
  // Housekeeping order (S01): Bot Chat drain, stale execution sweep, due scan.
  await drainHermesBotChatPending(store, { deliverBotChat: deps.deliverBotChat, nowMs })
  sweepStaleHermesCronExecutions(store, nowMs, owner)
  const canDispatch = deps.canDispatch !== undefined ? deps.canDispatch() : true
  const runs = activeRunsFor(store)
  for (const jobSnapshot of loaded.value) {
    try {
      const entry = await evaluateHermesCronJob(nowMs, deps, owner, jobSnapshot, canDispatch, runs)
      entries.push(entry)
    } catch (error) {
      entries.push({ job_id: jobSnapshot.id, action: "error", code: "hermes_cron_due_scan_error", reason: errText(error) })
    }
  }
  store.recordTickerHeartbeat(true, nowMs)
  return { ok: true, now_ms: nowMs, entries, fired: entries.filter((e) => e.action === "fired" || e.action === "catch_up").length, health: hermesCronHealth(store, nowMs) }
}

/** Claimed/running rows whose owner claim expired become unknown, never retried. */
export function sweepStaleHermesCronExecutions(store: HermesCronStore, nowMs: number, currentOwner: string): number {
  const rows = listHermesCronExecutions(store)
  let swept = 0
  for (const row of rows) {
    if (row.status !== "claimed" && row.status !== "running") continue
    if (row.by === currentOwner) continue
    const created = hermesCronParseIsoMs(row.created_at)
    if (created !== null && nowMs - created > HERMES_CRON_FIRE_CLAIM_TTL_SECONDS * 1000) {
      row.status = "unknown"
      row.error = "owner proved gone after fire-claim TTL; outcome unknown, never retried"
      row.updated_at = hermesCronIso(nowMs)
      swept += 1
    }
  }
  if (swept > 0) saveHermesCronExecutions(store, rows)
  return swept
}

function isLiveClaim(job: HermesCronJob, nowMs: number): boolean {
  const claim = job.fire_claim
  if (claim === null || claim === undefined) return false
  const at = hermesCronParseIsoMs(claim.at)
  if (at === null) return false
  return nowMs - at < HERMES_CRON_FIRE_CLAIM_TTL_SECONDS * 1000 && at <= nowMs + 60_000
}

async function evaluateHermesCronJob(
  nowMs: number,
  deps: HermesCronEngineDeps,
  owner: string,
  snapshot: HermesCronJob,
  canDispatch: boolean,
  runs: Map<string, ActiveRun>,
): Promise<HermesCronTickEntry> {
  const store = deps.store
  const skip = (code: string, reason: string): HermesCronTickEntry => ({ job_id: snapshot.id, action: "skipped", code, reason })
  if (snapshot.enabled === false || snapshot.state === "paused") return skip("hermes_cron_job_paused", "job is paused/disabled")
  if (snapshot.state === "completed") return skip("hermes_cron_job_terminal", "job is terminal")
  const currentResult = store.getJob(snapshot.id)
  if (!currentResult.ok || currentResult.value === null) return skip("hermes_cron_job_not_found", "job vanished during scan")
  let job = currentResult.value

  // Pending-slot restore-once (S04): a stamp left by a dead owner (no live
  // claim) puts its instant back as next_run_at exactly one time.
  if (job.pending_slot !== null && job.pending_slot !== undefined && !isLiveClaim(job, nowMs)) {
    job = patchOrThrow(store, job.id, { next_run_at: job.pending_slot.scheduled_at, pending_slot: null })
  }
  if (isLiveClaim(job, nowMs)) return skip("hermes_cron_fire_claim_live", "a live fire claim owns this job")
  if (runs.size > 0 && [...runs.values()].some((r) => r.jobId === job.id)) return skip("hermes_cron_job_running", "job already running in this process")

  const slotMs0 = hermesCronParseIsoMs(job.next_run_at)
  if (slotMs0 === null) {
    // Recover a missing next_run_at from the schedule (S03 repair step).
    const computed = computeHermesCronNextRunMs(job.schedule, { baseMs: nowMs, timezone: store.jobTimezone(job), lastRunMs: hermesCronParseIsoMs(job.last_run_at) })
    if (!computed.ok) return { job_id: job.id, action: "error", code: computed.code, reason: computed.error }
    if (computed.value === null) return skip("hermes_cron_no_next_run", "schedule has no future occurrence")
    job = patchOrThrow(store, job.id, { next_run_at: hermesCronIso(computed.value) })
  }
  const slotMs = hermesCronParseIsoMs(job.next_run_at)
  if (slotMs === null) return skip("hermes_cron_no_next_run", "next_run_at unparseable after repair")
  const tz = store.jobTimezone(job)
  const graceSeconds = job.schedule.kind === "once" ? HERMES_CRON_ONESHOT_GRACE_SECONDS : hermesCronGraceForJob(job, store, slotMs)
  const spreadSeconds = hermesCronSpreadOffsetSeconds({
    jobId: job.id,
    slotMs,
    jitterSeconds: job.jitter_seconds ?? null,
    kind: job.schedule.kind,
    graceSeconds,
    salt: store.spreadSalt(),
  })
  const effectiveSlotMs = slotMs + spreadSeconds * 1000
  if (nowMs < effectiveSlotMs) return skip("hermes_cron_not_due", "next occurrence has not arrived (jitter spread included)")

  // Occurrence dedup (S05): a completed ledger row consumes the slot.
  const prior = hermesCronOccurrenceState(store, job.id, slotMs)
  if (prior !== undefined && prior.status === "completed") {
    const computed = computeHermesCronNextRunMs(job.schedule, { baseMs: slotMs, timezone: tz })
    if (computed.ok) patchOrThrow(store, job.id, { next_run_at: computed.value !== null ? hermesCronIso(computed.value) : null })
    return skip("hermes_cron_occurrence_consumed", `occurrence ${hermesCronIso(slotMs)} already completed in the ledger`)
  }
  if (prior !== undefined && (prior.status === "claimed" || prior.status === "running")) {
    return skip("hermes_cron_occurrence_in_flight", `occurrence ${hermesCronIso(slotMs)} is in flight in the ledger`)
  }

  const latenessSeconds = Math.max(0, Math.floor((nowMs - effectiveSlotMs) / 1000))
  const isRecurring = job.schedule.kind !== "once"
  let catchUpFire = false
  let futureSlotMs: number | null = null
  if (isRecurring && latenessSeconds > graceSeconds) {
    // Missed recurring (S06): count slots (cap 1000), fast-forward, book once.
    const missed = countMissedSlots(store, job, slotMs, nowMs)
    futureSlotMs = missed.nextMs
    const slotKey = `missed:${job.id}:${hermesCronIso(slotMs)}`
    const alreadyBooked = listHermesCronExecutions(store).some((r) => r.execution_id === slotKey)
    if (!alreadyBooked) {
      recordHermesCronExecution(store, {
        execution_id: slotKey,
        job_id: job.id,
        status: "missed",
        scheduled_instant: hermesCronIso(slotMs),
        by: owner,
        extra_slot: false,
        error: `missed x${missed.count}`,
        output_preview: null,
        lateness_kind: "catch_up",
      }, nowMs)
    }
    const catchUp = job.catch_up ?? deps.defaultCatchUp ?? true
    const explicitGraceMiss = typeof job.grace_minutes === "number" && job.catch_up !== true
    if (catchUp && !explicitGraceMiss) {
      catchUpFire = true
    } else {
      patchOrThrow(store, job.id, { next_run_at: futureSlotMs !== null ? hermesCronIso(futureSlotMs) : null })
      return { job_id: job.id, action: "missed", missed_count: missed.count, scheduled_at: hermesCronIso(slotMs), reason: `missed x${missed.count}; fast-forwarded past grace` }
    }
  }
  if (!isRecurring && latenessSeconds > HERMES_CRON_ONESHOT_GRACE_SECONDS) {
    // Missed one-shot (S07): hold/outage coverage extends grace; else retire.
    const covered = isOneshotGraceCovered(store, job, slotMs, nowMs, deps)
    if (!covered && job.catch_up !== true) {
      const diagnostic = `one-shot missed: scheduled ${hermesCronIso(slotMs)}, tick at ${hermesCronIso(nowMs)} is past the ${HERMES_CRON_ONESHOT_GRACE_SECONDS}s grace window`
      store.saveJobOutput(job.id, diagnostic, nowMs)
      recordHermesCronExecution(store, {
        execution_id: `missed:${job.id}:${hermesCronIso(slotMs)}`,
        job_id: job.id,
        status: "missed",
        scheduled_instant: hermesCronIso(slotMs),
        by: owner,
        extra_slot: false,
        error: "missed x1",
        output_preview: diagnostic.slice(0, 280),
        lateness_kind: "catch_up",
      }, nowMs)
      patchOrThrow(store, job.id, { state: "completed", enabled: false, next_run_at: null, last_error: diagnostic })
      return { job_id: job.id, action: "retired", scheduled_at: hermesCronIso(slotMs), reason: diagnostic }
    }
  }

  if (!canDispatch) {
    stampHermesCronDispatchHold(store, nowMs)
    return skip("hermes_cron_dispatch_held", "dispatch hold active (gateway draining); due job left untouched")
  }

  // Exact-name dep refusals happen BEFORE advancing the occurrence.
  const needsTurn = job.no_agent !== true
  const needsScript = (job.script ?? null) !== null
  const needsMonitor = (job.monitor_script ?? null) !== null || (job.monitor_url ?? null) !== null
  if (needsMonitor && deps.fetchCronMonitorSource === undefined) {
    return { job_id: job.id, action: "error", code: "hermes_cron_monitor_source_missing", reason: `hermes_cron_monitor_source_missing: monitor job requires the injected dep '${HERMES_CRON_MONITOR_DEP}'; occurrence not advanced`, scheduled_at: hermesCronIso(slotMs) }
  }
  if (needsScript && deps.runCronScript === undefined) {
    return { job_id: job.id, action: "error", code: "hermes_cron_script_runner_missing", reason: `hermes_cron_script_runner_missing: script job requires the injected dep '${HERMES_CRON_SCRIPT_DEP}'; occurrence not advanced`, scheduled_at: hermesCronIso(slotMs) }
  }
  if (needsTurn && deps.runTurn === undefined) {
    return { job_id: job.id, action: "error", code: "hermes_cron_turn_runner_missing", reason: `hermes_cron_turn_runner_missing: agent job requires the injected dep '${HERMES_CRON_TURN_DEP}'; occurrence not advanced`, scheduled_at: hermesCronIso(slotMs) }
  }
  const targets = resolveHermesCronDeliveryTargets(job)
  const needsDelivery = targets.some((t) => t.kind !== "local")
  if (needsDelivery && deps.deliverCronResult === undefined) {
    return { job_id: job.id, action: "error", code: "hermes_cron_delivery_missing", reason: `hermes_cron_delivery_missing: delivery targets require the injected dep '${HERMES_CRON_DELIVERY_DEP}'; occurrence not advanced`, scheduled_at: hermesCronIso(slotMs) }
  }

  // Advance-before-dispatch (S04): persist pending_slot + next occurrence
  // BEFORE the claim and any execution, in one store save.
  if (isRecurring && catchUpFire && futureSlotMs !== null) {
    patchOrThrow(store, job.id, {
      pending_slot: { scheduled_at: hermesCronIso(slotMs), at: hermesCronIso(nowMs), by: owner },
      next_run_at: hermesCronIso(futureSlotMs),
      last_dispatch: { scheduled_at: hermesCronIso(slotMs), dispatched_at: hermesCronIso(nowMs), lateness_seconds: latenessSeconds, kind: classifyHermesCronDispatchLateness(latenessSeconds, graceSeconds) },
    })
  } else if (isRecurring) {
    const advanced = store.advanceRecurringBeforeDispatch(job.id, nowMs, owner)
    if (!advanced.ok) return { job_id: job.id, action: "error", code: advanced.code, reason: advanced.error }
  }
  const fresh = store.getJob(job.id)
  if (!fresh.ok || fresh.value === null) return skip("hermes_cron_job_not_found", "job vanished during advance")
  job = fresh.value

  const executionId = (deps.executionIdGen ?? (() => randomBytes(8).toString("hex")))()
  const fired = await fireClaimedJob({ job, slotMs, nowMs, deps, owner, executionId, extraSlot: false, latenessSeconds, graceSeconds, runs })
  return { job_id: job.id, action: fired.action, code: fired.code, reason: fired.reason, execution_id: executionId, scheduled_at: hermesCronIso(slotMs) }
}

function patchOrThrow(store: HermesCronStore, jobId: string, patch: Partial<HermesCronJob>): HermesCronJob {
  const result = store.patchJob(jobId, patch)
  if (!result.ok) throw new Error(result.error)
  return result.value
}

function countMissedSlots(store: HermesCronStore, job: HermesCronJob, slotMs: number, nowMs: number): { count: number; nextMs: number | null } {
  const tz = store.jobTimezone(job)
  // The due slot itself is the first missed occurrence; count forward to now.
  let count = 1
  let cursor = slotMs
  let nextMs: number | null = null
  while (count < HERMES_CRON_MAX_COUNTED_SLOTS) {
    const computed = computeHermesCronNextRunMs(job.schedule, { baseMs: cursor, timezone: tz })
    if (!computed.ok || computed.value === null) {
      nextMs = null
      break
    }
    nextMs = computed.value
    if (computed.value > nowMs) break
    count += 1
    cursor = computed.value
  }
  if (count >= HERMES_CRON_MAX_COUNTED_SLOTS && nextMs !== null && nextMs <= nowMs) {
    // Capped counting: fast-forward straight past now for the remainder.
    const past = computeHermesCronNextRunMs(job.schedule, { baseMs: nowMs, timezone: tz })
    if (past.ok) nextMs = past.value
  }
  return { count: Math.max(1, count), nextMs }
}

function isOneshotGraceCovered(store: HermesCronStore, job: HermesCronJob, slotMs: number, nowMs: number, deps: HermesCronEngineDeps): boolean {
  void job
  if (hermesCronOutageCovers(store, slotMs)) return true
  if (deps.holdUntilMs !== undefined) {
    const holdUntilMs = deps.holdUntilMs
    const hold = readHermesCronDispatchHold(store)
    const lastTickMs = (hold !== null ? hermesCronParseIsoMs(hold.last) : null) ?? holdUntilMs
    const extendedDeadline = Math.min(holdUntilMs + 1800_000, lastTickMs + 60_000) + HERMES_CRON_ONESHOT_GRACE_SECONDS * 1000
    if (slotMs <= holdUntilMs && nowMs <= extendedDeadline) return true
    if (slotMs <= holdUntilMs && nowMs <= holdUntilMs + 1800_000) return true
  }
  return false
}

export interface HermesCronDispatchHold {
  since: string
  last: string
}

export function hermesCronDispatchHoldPath(store: HermesCronStore): string {
  return join(store.cronDir, "dispatch_held.json")
}

export function stampHermesCronDispatchHold(store: HermesCronStore, nowMs: number): HermesCronDispatchHold {
  const existing = readHermesCronDispatchHold(store)
  const hold: HermesCronDispatchHold = {
    since: existing?.since ?? hermesCronIso(nowMs),
    last: hermesCronIso(nowMs),
  }
  atomicWriteHermesCronJson(hermesCronDispatchHoldPath(store), hold)
  return hold
}

export function readHermesCronDispatchHold(store: HermesCronStore): HermesCronDispatchHold | null {
  const path = hermesCronDispatchHoldPath(store)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as HermesCronDispatchHold
    return typeof parsed.since === "string" && typeof parsed.last === "string" ? parsed : null
  } catch (error) {
    void errText(error)
    return null
  }
}

// ---------------------------------------------------------------------------
// One claimed fire: claim -> ledger -> pregates -> script/monitor -> turn
// -> output -> delivery -> fenced bookkeeping (E01-E10)
// ---------------------------------------------------------------------------

interface FireOutcome {
  action: HermesCronTickEntry["action"]
  code?: string
  reason?: string
}

async function fireClaimedJob(input: {
  job: HermesCronJob
  slotMs: number | null
  nowMs: number
  deps: HermesCronEngineDeps
  owner: string
  executionId: string
  extraSlot: boolean
  latenessSeconds: number
  graceSeconds: number
  runs: Map<string, ActiveRun>
  extraPrompt?: string
}): Promise<FireOutcome> {
  const { job, deps, owner } = input
  const store = deps.store
  const nowMs = input.nowMs
  const claim = store.claimJobForFire(job.id, { nowMs, by: owner, manual: input.extraSlot })
  if (!claim.ok) return { action: "skipped", code: claim.code, reason: claim.error }
  const token = claim.value.token
  recordHermesCronExecution(store, {
    execution_id: input.executionId,
    job_id: job.id,
    status: "claimed",
    scheduled_instant: input.slotMs !== null ? hermesCronIso(input.slotMs) : null,
    by: owner,
    extra_slot: input.extraSlot,
    error: null,
    output_preview: null,
    lateness_kind: input.extraSlot ? null : classifyHermesCronDispatchLateness(input.latenessSeconds, input.graceSeconds),
  }, nowMs)
  const controller = new AbortController()
  const run: ActiveRun = { executionId: input.executionId, jobId: job.id, controller, cancelReason: null }
  input.runs.set(input.executionId, run)
  const finishCancelled = (reason: string): FireOutcome => {
    finishHermesCronExecution(store, input.executionId, "cancelled", { error: reason }, nowMs)
    store.clearFireClaim(job.id, token)
    return { action: "error", code: "hermes_cron_fire_cancelled", reason }
  }
  try {
    const cancelReason0 = hermesCronCancellationRequested(store, input.executionId)
    if (cancelReason0 !== null || controller.signal.aborted) return finishCancelled(cancelReason0 ?? "cancelled before turn")
    // Pregates (E02): empty payload blocks and pauses without a turn.
    if ((job.prompt ?? "").trim() === "" && (job.script ?? null) === null && (job.skills ?? []).length === 0) {
      const error = "empty payload: no prompt, script, or skills on this job"
      finishHermesCronExecution(store, input.executionId, "failed", { error }, nowMs)
      recordHermesCronIncident(store, { jobId: job.id, errorText: error, nowMs, repeatAlertHours: deps.failureRepeatAlertHours })
      store.markJobRun(job.id, token, { nowMs, status: "error", error, manual: input.extraSlot })
      patchOrThrow(store, job.id, { enabled: false, state: "paused", paused_reason: "empty payload blocked at fire time" })
      return { action: "error", code: "hermes_cron_empty_payload", reason: error }
    }
    let scriptStdout: string | undefined
    if ((job.script ?? null) !== null && deps.runCronScript !== undefined) {
      const scriptResult = await deps.runCronScript({ job, script: job.script as string, workdir: job.workdir ?? null, executionId: input.executionId })
      if (scriptResult.error !== undefined) {
        return await failFire(store, deps, job, token, input, `script failed: ${scriptResult.error}`, "script")
      }
      scriptStdout = scriptResult.stdout
      // Wake gate: {"wakeAgent":false} stdout suppresses the turn silently.
      const trimmed = scriptStdout.trim()
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>
          if (parsed["wakeAgent"] === false && job.no_agent !== true) {
            finishHermesCronExecution(store, input.executionId, "no_change", { output: scriptStdout }, nowMs)
            store.markJobRun(job.id, token, { nowMs, status: "completed", manual: input.extraSlot })
            return { action: "no_change", reason: "script wake gate suppressed the agent run" }
          }
        } catch (error) {
          void errText(error)
        }
      }
    }
    let monitorBlock: string | undefined
    const monitorSource = job.monitor_script ?? job.monitor_url ?? null
    if (monitorSource !== null) {
      if (deps.fetchCronMonitorSource === undefined) {
        return { action: "error", code: "hermes_cron_monitor_source_missing", reason: `hermes_cron_monitor_source_missing: dep '${HERMES_CRON_MONITOR_DEP}'` }
      }
      let currentOutput: string
      try {
        currentOutput = await deps.fetchCronMonitorSource({ job, source: monitorSource })
      } catch (error) {
        return await failFire(store, deps, job, token, input, `monitor source failed: ${errText(error)}`, "script")
      }
      const hash = hashHermesCronMonitorOutput(currentOutput)
      const previous = job.monitor_state ?? null
      if (previous !== null && previous.hash === hash) {
        finishHermesCronExecution(store, input.executionId, "no_change", { output: currentOutput }, nowMs)
        store.markJobRun(job.id, token, { nowMs, status: "completed", manual: input.extraSlot })
        return { action: "no_change", reason: "monitor output unchanged; agent run suppressed" }
      }
      monitorBlock = hermesCronMonitorBlock(previous?.output ?? null, currentOutput)
      // Staged commit: hash advances only with the fenced terminal write below.
      job.monitor_state = { hash, at: hermesCronIso(nowMs), output: currentOutput }
    }

    const isCancelledNow = (): boolean => run.cancelReason !== null || controller.signal.aborted || hermesCronCancellationRequested(store, input.executionId) !== null
    let output = ""
    let turnError: string | null = null
    let toolsUsed: number | undefined
    let unreachable = false
    if (job.no_agent === true) {
      output = scriptStdout ?? ""
    } else {
      const prompt = assembleHermesCronPrompt(store, job, { extraPrompt: input.extraPrompt, scriptStdout, monitorBlock })
      const findings = scanForThreats(prompt)
      if (findings.length > 0) {
        return await failFire(store, deps, job, token, input, `assembled prompt threat scan refused (${[...new Set(findings)].join(", ")})`, "agent")
      }
      if (deps.runTurn === undefined) {
        return { action: "error", code: "hermes_cron_turn_runner_missing", reason: `hermes_cron_turn_runner_missing: dep '${HERMES_CRON_TURN_DEP}'` }
      }
      finishHermesCronExecution(store, input.executionId, "running", {}, nowMs)
      const turn = await deps.runTurn({
        job,
        prompt,
        sessionId: `cron_${job.id}_${nowMs}`,
        executionId: input.executionId,
        scheduledInstantMs: input.slotMs,
        extraSlot: input.extraSlot,
        signal: controller.signal,
        inactivityTimeoutSeconds: resolveHermesCronInactivityTimeoutSeconds(deps),
        isCancelled: isCancelledNow,
      })
      toolsUsed = turn.toolsUsed
      unreachable = turn.unreachable === true
      if (isCancelledNow()) return finishCancelled(run.cancelReason ?? hermesCronCancellationRequested(store, input.executionId) ?? "cancelled during turn")
      if (turn.status === "error") {
        turnError = turn.error ?? "turn failed"
      } else {
        output = turn.output ?? turn.summary ?? ""
      }
    }
    if (monitorBlock !== undefined && job.monitor_state) {
      patchOrThrow(store, job.id, { monitor_state: job.monitor_state })
    }
    if (turnError !== null) {
      // Transient ladders (S12): quota parking and unreachable retries persist on the job.
      const retryAfter = parseHermesCronQuotaRetrySeconds(turnError)
      const outcome = await failFire(store, deps, job, token, input, turnError, "agent")
      if (retryAfter !== null) {
        const latest = store.getJob(job.id)
        if (latest.ok && latest.value !== null) applyHermesCronQuotaHold(store, job.id, retryAfter, nowMs)
      }
      if (unreachable && toolsUsed === 0 && (deps.retryUnreachable ?? true) && job.schedule.kind !== "once") {
        const attempt = job.unreachable_attempt ?? 0
        const storageBusy = /storage|busy|database locked/i.test(turnError)
        const retryMs = nextHermesCronUnreachableRetryMs(attempt, storageBusy, nowMs)
        if (retryMs !== null) {
          patchOrThrow(store, job.id, { unreachable_retry_at: hermesCronIso(retryMs), unreachable_attempt: attempt + 1, next_run_at: hermesCronIso(retryMs) })
          if (deps.warn) deps.warn("hermes cron unreachable retry scheduled", { jobId: job.id, attempt: attempt + 1, retryAt: hermesCronIso(retryMs) })
        }
      }
      return outcome
    }
    // Any run reaching the model clears transient recovery state.
    if (job.unreachable_attempt !== undefined || job.unreachable_retry_at) {
      patchOrThrow(store, job.id, { unreachable_attempt: 0, unreachable_retry_at: null })
    }
    patchOrThrow(store, job.id, { quota_hold_until: null })
    resolveHermesCronIncidentsForJob(store, job.id, nowMs)
    store.saveJobOutput(job.id, output, nowMs)
    const failure = false
    const deliveryOutcome = await deliverHermesCronOutput(store, deps, job, input.executionId, output, failure, nowMs)
    if (!deliveryOutcome.ok) {
      return await failFire(store, deps, job, token, input, deliveryOutcome.error ?? "delivery failed", "delivery")
    }
    finishHermesCronExecution(store, input.executionId, "completed", { output }, nowMs)
    const lateness = input.slotMs !== null ? classifyHermesCronDispatchLateness(input.latenessSeconds, input.graceSeconds) : "on_time"
    const marked = store.markJobRun(job.id, token, { nowMs, status: "completed", manual: input.extraSlot })
    if (!marked.ok) return { action: "error", code: marked.code, reason: marked.error }
    void lateness
    return { action: input.latenessSeconds > input.graceSeconds ? "catch_up" : "fired" }
  } catch (error) {
    return await failFire(store, deps, job, token, input, errText(error), "agent")
  } finally {
    input.runs.delete(input.executionId)
  }
}

async function failFire(
  store: HermesCronStore,
  deps: HermesCronEngineDeps,
  job: HermesCronJob,
  token: string,
  input: { executionId: string; extraSlot: boolean; nowMs: number },
  error: string,
  lane: string,
): Promise<FireOutcome> {
  // Failure-lane delivery first (fenced write-back lands on the job record).
  await deliverHermesCronOutput(store, deps, job, input.executionId, error, true, input.nowMs)
  finishHermesCronExecution(store, input.executionId, "failed", { error }, input.nowMs)
  recordHermesCronIncident(store, { jobId: job.id, errorText: error, lane, nowMs: input.nowMs, repeatAlertHours: deps.failureRepeatAlertHours })
  const marked = store.markJobRun(job.id, token, { nowMs: input.nowMs, status: "error", error, manual: input.extraSlot })
  if (!marked.ok) return { action: "error", code: marked.code, reason: marked.error }
  return { action: "error", code: "hermes_cron_fire_failed", reason: error }
}

export function wrapHermesCronDeliveredOutput(job: HermesCronJob, output: string, depsWrapDefault?: boolean): string {
  const wrap = job.wrap_response ?? depsWrapDefault ?? false
  if (!wrap) return output
  return `[cron:${job.id} ${job.name ?? ""}]\n${output}\n[/cron:${job.id}]`
}

async function deliverHermesCronOutput(
  store: HermesCronStore,
  deps: HermesCronEngineDeps,
  job: HermesCronJob,
  executionId: string,
  output: string,
  failure: boolean,
  nowMs: number,
): Promise<{ ok: boolean; error?: string }> {
  const deliverField = failure && job.failure_deliver ? job.failure_deliver : job.deliver
  const probeJob: HermesCronJob = { ...job, deliver: deliverField }
  const targets = resolveHermesCronDeliveryTargets(probeJob)
  const external = targets.filter((t) => t.kind !== "local")
  const hasInbox = targets.some((t) => t.kind === "inbox")
  let inbox: HermesCronInboxFiling | null = null
  if (hasInbox) {
    if (job.no_agent === true) {
      return { ok: false, error: "inbox delivery refused for no_agent script jobs (no run session exists)" }
    }
    inbox = fileHermesCronInbox(store, job, output, nowMs)
  }
  if (failure && deliverField === "local") return { ok: true }
  if (external.length === 0) return { ok: true }
  if (deps.deliverCronResult === undefined) {
    return { ok: false, error: `hermes_cron_delivery_missing: dep '${HERMES_CRON_DELIVERY_DEP}'` }
  }
  if (output === "" && job.no_agent === true) return { ok: true }
  const wrapped = wrapHermesCronDeliveredOutput(job, output)
  try {
    const result = await deps.deliverCronResult({ job, executionId, output: wrapped, targets, failure, inbox })
    if (isRecord(result) && result["ok"] === false) {
      const error = typeof result["error"] === "string" ? (result["error"] as string) : "delivery refused"
      patchOrThrow(store, job.id, { last_delivery_error: error })
      return { ok: false, error }
    }
    return { ok: true }
  } catch (error) {
    const text = errText(error)
    patchOrThrow(store, job.id, { last_delivery_error: text })
    return { ok: false, error: text }
  }
}

/** Failure-lane delivery for a failed fire, fenced by execution (E09 write-back, sync path). */
export async function deliverHermesCronFailure(
  store: HermesCronStore,
  deps: HermesCronEngineDeps,
  job: HermesCronJob,
  executionId: string,
  errorText: string,
  nowMs: number,
): Promise<{ ok: boolean; error?: string }> {
  return deliverHermesCronOutput(store, deps, job, executionId, errorText, true, nowMs)
}

// ---------------------------------------------------------------------------
// Extra fires (S11): manual run-now leaves pending slot + repeat budget alone
// ---------------------------------------------------------------------------

export async function triggerHermesCronJobNow(
  store: HermesCronStore,
  ref: string,
  deps: Omit<HermesCronEngineDeps, "store"> & { nowMs: number; extraPrompt?: string },
): Promise<HermesCronResult<{ job: HermesCronJob; execution_id: string; action: string }>> {
  const resolved = store.resolveJobRef(ref)
  if (!resolved.ok) return resolved
  const job = resolved.value
  if (job.no_agent !== true && deps.runTurn === undefined) {
    return fail("hermes_cron_turn_runner_missing", `extra fire requires the injected dep '${HERMES_CRON_TURN_DEP}'`, HERMES_CRON_TURN_DEP)
  }
  const targets = resolveHermesCronDeliveryTargets(job)
  if (targets.some((t) => t.kind !== "local") && deps.deliverCronResult === undefined) {
    return fail("hermes_cron_delivery_missing", `extra fire requires the injected dep '${HERMES_CRON_DELIVERY_DEP}'`, HERMES_CRON_DELIVERY_DEP)
  }
  if ((job.script ?? null) !== null && deps.runCronScript === undefined) {
    return fail("hermes_cron_script_runner_missing", `extra fire requires the injected dep '${HERMES_CRON_SCRIPT_DEP}'`, HERMES_CRON_SCRIPT_DEP)
  }
  const executionId = (deps.executionIdGen ?? (() => randomBytes(8).toString("hex")))()
  const runs = activeRunsFor(store)
  const fired = await fireClaimedJob({
    job,
    slotMs: null,
    nowMs: deps.nowMs,
    deps: { ...deps, store },
    owner: deps.ownerId ?? store.ownerId(),
    executionId,
    extraSlot: true,
    latenessSeconds: 0,
    graceSeconds: HERMES_CRON_ONESHOT_GRACE_SECONDS,
    runs,
    extraPrompt: deps.extraPrompt,
  })
  const after = store.getJob(job.id)
  const afterJob = after.ok && after.value !== null ? after.value : job
  // Settle: a one-shot whose slot passed during an extra fire completes now;
  // recurring jobs keep their pending scheduled occurrence untouched.
  if (afterJob.schedule.kind === "once") {
    const runAt = hermesCronParseIsoMs(afterJob.schedule.run_at)
    if (runAt !== null && runAt <= deps.nowMs) {
      patchOrThrow(store, job.id, { state: "completed", enabled: false, next_run_at: null })
    }
  }
  return succeed({ job: afterJob, execution_id: executionId, action: fired.action })
}

// ---------------------------------------------------------------------------
// Provider abstraction (E11/S02): trigger axis only, execution stays here.
// ---------------------------------------------------------------------------

export interface HermesCronProvider {
  name: string
  isAvailable: () => boolean
  fireDue: (nowMs: number) => Promise<HermesCronTickResult>
}

export function createHermesInProcessCronProvider(deps: HermesCronEngineDeps): HermesCronProvider {
  return {
    name: "in-process",
    isAvailable: () => true,
    fireDue: (nowMs: number) => tickHermesCron(nowMs, deps),
  }
}

/** Exponential backoff for ticker failures, capped at 15 minutes (S02). */
export function hermesCronProviderBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 60_000
  return Math.min(60_000 * 2 ** Math.min(consecutiveFailures - 1, 10), 15 * 60_000)
}

export interface HermesChronosProvider {
  name: "chronos"
  isAvailable: () => boolean
  armAll: (nowMs: number) => Promise<HermesCronResult<number>>
  onExternalFire: (input: { jobId: string; token: unknown; nowMs: number }) => Promise<HermesCronResult<{ execution_id: string }>>
}

export function createHermesChronosCronProvider(deps: HermesCronEngineDeps): HermesChronosProvider {
  const transport = deps.chronosTransport
  return {
    name: "chronos",
    isAvailable: () => transport !== undefined && transport.isConfigured(),
    async armAll(nowMs: number): Promise<HermesCronResult<number>> {
      if (transport === undefined) {
        return fail("hermes_cron_chronos_missing", `chronos provider requires the injected dep '${HERMES_CRON_CHRONOS_DEP}'`, HERMES_CRON_CHRONOS_DEP)
      }
      if (!transport.isConfigured()) return fail("hermes_cron_chronos_unconfigured", "chronos transport reports unconfigured; built-in ticker remains the fallback")
      const jobs = deps.store.listJobs(true)
      if (!jobs.ok) return jobs
      let armed = 0
      for (const job of jobs.value) {
        if (job.enabled === false || job.state === "paused" || job.state === "completed") continue
        const slotMs = hermesCronParseIsoMs(job.next_run_at)
        if (slotMs === null) continue
        void nowMs
        await transport.arm({ jobId: job.id, scheduledInstantMs: slotMs, schedule: job.schedule, timezone: deps.store.jobTimezone(job) })
        armed += 1
      }
      return succeed(armed)
    },
    async onExternalFire(input): Promise<HermesCronResult<{ execution_id: string }>> {
      if (transport === undefined) {
        return fail("hermes_cron_chronos_missing", `chronos fire requires the injected dep '${HERMES_CRON_CHRONOS_DEP}'`, HERMES_CRON_CHRONOS_DEP)
      }
      if (!transport.verifyFire(input.token)) {
        return fail("hermes_cron_chronos_token_refused", "external fire token refused; no claim taken")
      }
      const resolved = deps.store.resolveJobRef(input.jobId)
      if (!resolved.ok) return resolved
      const executionId = (deps.executionIdGen ?? (() => randomBytes(8).toString("hex")))()
      const fired = await fireClaimedJob({
        job: resolved.value,
        slotMs: hermesCronParseIsoMs(resolved.value.next_run_at),
        nowMs: input.nowMs,
        deps,
        owner: deps.ownerId ?? deps.store.ownerId(),
        executionId,
        extraSlot: false,
        latenessSeconds: 0,
        graceSeconds: HERMES_CRON_ONESHOT_GRACE_SECONDS,
        runs: activeRunsFor(deps.store),
      })
      if (fired.action === "error" || fired.action === "skipped") {
        return fail(fired.code ?? "hermes_cron_chronos_fire_failed", fired.reason ?? "chronos fire failed")
      }
      return succeed({ execution_id: executionId })
    },
  }
}

/**
 * ensure_named_job plugin-API parity (X07): returns the stored job, or
 * creates and registers it; ambiguous names create nothing, existing jobs
 * are never prompt/schedule-updated by this door.
 */
export async function ensureNamedHermesCronJob(
  store: HermesCronStore,
  input: { name: string; schedule: string | HermesCronSchedule; prompt?: string; [key: string]: unknown },
): Promise<HermesCronResult<HermesCronJob>> {
  const existing = store.listJobs(true)
  if (existing.ok) {
    const lower = input.name.toLowerCase()
    const matches = existing.value.filter((j) => typeof j.name === "string" && j.name.toLowerCase() === lower)
    if (matches.length === 1) return succeed(matches[0]!)
    if (matches.length > 1) return fail("hermes_cron_job_ambiguous", `job name '${input.name}' is ambiguous; nothing created`, undefined)
  }
  const created = await store.createJob({ ...input, name: input.name, prompt: typeof input.prompt === "string" ? input.prompt : "" })
  return created
}

// ---------------------------------------------------------------------------
// W5 cronjob_manage service surface (backs `hermes-cron-service`)
// ---------------------------------------------------------------------------

export interface HermesCronService {
  manage: (args: Record<string, unknown>) => Promise<unknown>
  tick: (nowMs: number) => Promise<HermesCronTickResult>
  cancelExecution: (executionId: string, reason?: string) => boolean
  store: HermesCronStore
}

export function createHermesCronService(deps: HermesCronEngineDeps): HermesCronService {
  const store = deps.store
  const nowOf = (args: Record<string, unknown>): number => (typeof args["now_ms"] === "number" ? (args["now_ms"] as number) : Date.now())
  const manage = async (args: Record<string, unknown>): Promise<unknown> => {
    const action = typeof args["action"] === "string" ? (args["action"] as string) : ""
    const ref = typeof args["job_id"] === "string" ? (args["job_id"] as string) : typeof args["jobId"] === "string" ? (args["jobId"] as string) : ""
    switch (action) {
      case "create": {
        // The model-facing door deliberately does not forward model pins.
        const createArgs: Record<string, unknown> = { ...args }
        delete createArgs["action"]
        delete createArgs["sessionID"]
        delete createArgs["now_ms"]
        if (createArgs["pinned"] !== true) {
          delete createArgs["model"]
          delete createArgs["provider"]
          delete createArgs["base_url"]
        }
        const schedule = typeof createArgs["schedule"] === "string" ? (createArgs["schedule"] as string) : ""
        if (schedule === "") return { ok: false, code: "hermes_cron_schedule_invalid", error: "hermes_cron_schedule_invalid: create requires a schedule", tool: "cronjob_manage" }
        const created = await store.createJob(createArgs as never)
        return created.ok ? { ok: true, job: created.value } : { ok: false, code: created.code, error: created.error, tool: "cronjob_manage", ...(created.missingDep !== undefined ? { missingDep: created.missingDep } : {}) }
      }
      case "list": {
        const listed = store.listJobs(true)
        if (!listed.ok) return { ok: false, code: listed.code, error: listed.error, tool: "cronjob_manage" }
        const executions = listHermesCronExecutions(store)
        const jobs = listed.value.map((job) => {
          const own = executions.filter((e) => e.job_id === job.id)
          const latest = own[own.length - 1]
          const live = own.find((e) => e.status === "claimed" || e.status === "running")
          return { ...job, latest_execution: latest ?? null, live_execution: live ?? null }
        })
        return { ok: true, jobs }
      }
      case "update": {
        if (ref === "") return { ok: false, code: "hermes_cron_job_ref_missing", error: "hermes_cron_job_ref_missing: update requires job_id", tool: "cronjob_manage" }
        const { action: _a, job_id: _j, jobId: _j2, sessionID: _s, now_ms: _n, ...updates } = args
        void _a; void _j; void _j2; void _s; void _n
        const updated = await store.updateJob(ref, updates as never)
        return updated.ok ? { ok: true, job: updated.value } : { ok: false, code: updated.code, error: updated.error, tool: "cronjob_manage" }
      }
      case "pause": {
        const paused = store.pauseJob(ref, typeof args["paused_reason"] === "string" ? (args["paused_reason"] as string) : undefined)
        return paused.ok ? { ok: true, job: paused.value } : { ok: false, code: paused.code, error: paused.error, tool: "cronjob_manage" }
      }
      case "resume": {
        const resumed = store.resumeJob(ref, { atMs: nowOf(args) })
        return resumed.ok ? { ok: true, job: resumed.value } : { ok: false, code: resumed.code, error: resumed.error, tool: "cronjob_manage" }
      }
      case "remove": {
        const removed = store.removeJob(ref)
        return removed.ok ? { ok: true, removed: removed.value } : { ok: false, code: removed.code, error: removed.error, tool: "cronjob_manage" }
      }
      case "run":
      case "run_now":
      case "trigger": {
        const fired = await triggerHermesCronJobNow(store, ref, {
          ...deps,
          nowMs: nowOf(args),
          ...(typeof args["extra_prompt"] === "string" ? { extraPrompt: args["extra_prompt"] as string } : {}),
        })
        return fired.ok
          ? { ok: true, job: fired.value.job, execution_id: fired.value.execution_id, action: fired.value.action }
          : { ok: false, code: fired.code, error: fired.error, tool: "cronjob_manage", ...(fired.missingDep !== undefined ? { missingDep: fired.missingDep } : {}) }
      }
      case "cancel": {
        const executionId = typeof args["execution_id"] === "string" ? (args["execution_id"] as string) : ""
        const target = executionId !== "" ? executionId : listHermesCronExecutions(store).filter((e) => e.job_id === ref && (e.status === "claimed" || e.status === "running")).pop()?.execution_id ?? ""
        if (target === "") return { ok: false, code: "hermes_cron_no_live_execution", error: "hermes_cron_no_live_execution: no running execution to cancel for this job", tool: "cronjob_manage" }
        const cancelled = cancelActiveHermesCronRun(store, target, typeof args["reason"] === "string" ? (args["reason"] as string) : "cancelled via cronjob_manage")
        return { ok: true, execution_id: target, in_process: cancelled }
      }
      default:
        return { ok: false, code: "hermes_cron_action_refused", error: `hermes_cron_action_refused: unknown action '${action}'`, tool: "cronjob_manage" }
    }
  }
  return {
    manage,
    tick: (nowMs: number) => tickHermesCron(nowMs, deps),
    cancelExecution: (executionId: string, reason?: string) => cancelActiveHermesCronRun(store, executionId, reason ?? "cancelled by operator"),
    store,
  }
}

// ---------------------------------------------------------------------------
// MicroFeature: hermes-cron-engine
// ---------------------------------------------------------------------------

export function parseHermesCronEngineConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export interface HermesCronEngineFeatureDeps extends Omit<HermesCronEngineDeps, "store"> {
  profileHome?: string
  dataDir?: string
  store?: HermesCronStore
  storeOpts?: ConstructorParameters<typeof HermesCronStore>[1]
}

export function createHermesCronEngineFeature(deps: HermesCronEngineFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-cron-engine",
    apiVersion: 1,
    provides: ["hermes-cron-engine", "hermes-cron-service"],
    configSchema: { parse: parseHermesCronEngineConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const home = deps.profileHome ?? join(deps.dataDir ?? ctx.paths.dataDir, "hermes")
      const store = deps.store ?? new HermesCronStore(home, deps.storeOpts)
      const engineDeps: HermesCronEngineDeps = { ...deps, store }
      const service = createHermesCronService(engineDeps)
      ctx.services.set("hermes-cron-engine", service)
      ctx.services.set("hermes-cron-service", service)
      ctx.log("hermes-cron-engine ready", { profileHome: home })
      return {}
    },
  })
}
