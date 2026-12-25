import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  DoriSdkError,
  appendJsonlFirstCloseWins,
  atomicWriteJson,
  readJsonlFirstCloseWins,
} from "../kernel/dori-helpers.ts"
import type { ProbeWord } from "./lane-runtime.ts"

// Session migrate (DORI-COMPAT-PLAN sections 2.4 session-migrate row, 3.6 W5c
// migrate half, 7 W5c exit): `migrate_plan` / `migrate_run` fold into the
// lane-runtime service surface plus the `omo-port migrate` CLI (this file is
// the service half; src/cli/migrate.ts is the CLI half). No microlith and no
// tool claims live here; the integrator wires dispatch later.
//
// Lane/inbox durable access is defined structurally here as injected ports
// (MigrateLanePort, MigrateInboxPort). The parallel dori-lane-store exposes
// listInbox/ackInbox but no forward-marker repoint API, so the integrator
// adapts it to MigrateInboxPort; when no inbox port is injected, a
// filesystem default under the inbox dir sibling to the journal dir is used.
// The journal file is the authority for exactly-once forward-marker moves.
//
// No doriterm code is used. herdr/hc are external binaries reached only
// through the injected lane port (presence handled by term-gateway and
// lane-runtime); this module spawns nothing and knows no wire constants.

export const MIGRATE_KINDS = ["herdr", "hc", "opencode"] as const
export type MigrateKind = (typeof MIGRATE_KINDS)[number]

export const MIGRATE_EXIT = { ok: 0, rollbackNeeded: 3, usage: 64 } as const

export type MigrateStepAction = "plan" | "skip" | "defer"

export interface MigratePlanStep {
  action: MigrateStepAction
  reason: string
  /** Migration target kind for every step in the plan. */
  target: MigrateKind
  from: MigrateKind
  laneKey: string
  /** Named sub-step, for example "probe-target" or "deliver-handoff". */
  step: string
  /** Rollback inverse sub-step name, or null for read-only steps. */
  inverse: string | null
}

export interface MigrateTargetUnavailable {
  available: false
  reason?: string
}

export interface MigrateTargetAvailable {
  available: true
  reason?: string
}

export type MigrateTargetAvailability = MigrateTargetAvailable | MigrateTargetUnavailable

/** Synchronous availability probe for the pure planner. Async probes belong in migrate_run. */
export type MigrateProbeFn = (kind: MigrateKind) => boolean | MigrateTargetAvailability

export interface MigratePlanInput {
  laneKey: string
  from: string
  to: string
  /** Sync probe consulted for the target kind. Wins over `availability`. */
  probe?: MigrateProbeFn
  /** Static availability map consulted when no probe fn is given. Absent means available. */
  availability?: Partial<Record<MigrateKind, boolean>>
}

export interface MigrateRunInput extends MigratePlanInput {
  /** Caller-supplied run id for journal correlation; random when absent. */
  runId?: string
}

/**
 * Structural lane port, shaped after the lane-runtime session-runtime service
 * (src/features/lane-runtime.ts: listSessions/probe/read over backends
 * local/remote/tmux/hc) plus the delivery verbs migration needs. All methods
 * are optional so a SessionRuntimePort-shaped adapter can be wrapped, but
 * execution steps need `deliver` or `executeStep`, and rollback needs
 * `rollbackStep`, `deliver`, or `executeStep`.
 * - resolve: existence check for the lane. Returning null/undefined from a
 *   present resolve means lane not found and the run fails before any step.
 * - probe: target availability plus post-delivery verification. Results are
 *   interpreted by migrateProbeAvailability (boolean, probe word string, or
 *   a record with available/ok fields, the lane-runtime refusal shapes).
 * - deliver: executes one named migration sub-step on the target kind.
 */
export interface MigrateLanePort {
  resolve?(input: { laneKey: string }): Promise<unknown> | unknown
  probe?(input: { laneKey: string; kind: MigrateKind }): Promise<unknown> | unknown
  deliver?(input: MigrateStepExecutionInput): Promise<unknown> | unknown
  executeStep?(input: MigrateStepExecutionInput): Promise<unknown> | unknown
  rollbackStep?(input: MigrateStepExecutionInput): Promise<unknown> | unknown
}

export interface MigrateStepExecutionInput {
  laneKey: string
  from: MigrateKind
  to: MigrateKind
  /** Kind the step acts on: source for capture-handoff, target otherwise. */
  kind: MigrateKind
  step: string
  inverse: string | null
  /** True when this execution is a rollback replay of `step` (an inverse name). */
  rollback?: boolean
}

/**
 * Structural inbox port. `moveForwardMarker` re-points queued entries at the
 * target kind and moves the forward marker; it must report `moved: false`
 * when the marker was already moved. `restoreForwardMarker` is its rollback
 * inverse. When no inbox port is injected, the filesystem default applies.
 */
export interface MigrateInboxPort {
  listQueued?(laneKey: string): Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[]
  moveForwardMarker(input: {
    laneKey: string
    from: MigrateKind
    to: MigrateKind
    entries: readonly Record<string, unknown>[]
  }): Promise<{ moved: boolean; count?: number }> | { moved: boolean; count?: number }
  restoreForwardMarker?(input: {
    laneKey: string
    from: MigrateKind
    to: MigrateKind
    entries: readonly Record<string, unknown>[]
  }): Promise<unknown> | unknown
}

export interface MigrateRunDeps {
  lanePort: MigrateLanePort
  inboxPort?: MigrateInboxPort
  /**
   * Migrations journal directory. Journal file is
   * `<journalDir>/<laneKey>.jsonl`; pass `<dataDir>/dori/migrations` here.
   * When absent, `dataDir` derives `<dataDir>/dori/migrations`.
   */
  journalDir?: string
  /** Canonical port data dir; used only to derive journalDir and inboxDir defaults. */
  dataDir?: string
  /** Inbox dir for the filesystem default port. Defaults to the journal dir sibling `inbox/`. */
  inboxDir?: string
  now?: () => number
}

export type MigrateJournalRecordType = "plan" | "start" | "step" | "fail" | "rollback" | "done"

export interface MigrateJournalRecord {
  type: MigrateJournalRecordType
  laneKey: string
  from: MigrateKind
  to: MigrateKind
  runId: string
  at: string
  step?: string
  inverse?: string | null
  action?: MigrateStepAction
  status?: string
  reason?: string
  target?: MigrateKind
  /** Set on rollback records: the run whose completed steps are being undone. */
  targetRunId?: string
  steps?: MigratePlanStep[]
  details?: Record<string, unknown>
}

export interface MigrateStepOutcome {
  step: string
  status: "done" | "skipped" | "deferred"
  reason?: string
}

export type MigrateRunStatus = "done" | "skipped" | "deferred" | "failed" | "usage"

export interface MigrateRunResult {
  ok: boolean
  exitCode: number
  status: MigrateRunStatus
  laneKey: string
  from: string
  to: string
  runId: string
  journalPath: string
  steps: MigratePlanStep[]
  completedSteps: string[]
  stepOutcomes: MigrateStepOutcome[]
  failedStep?: string
  deferredStep?: string
  movedMarker?: boolean
  error?: string
}

export type MigrateRollbackStatus = "rolled-back" | "nothing-to-rollback" | "failed" | "usage"

export interface MigrateRollbackResult {
  ok: boolean
  exitCode: number
  status: MigrateRollbackStatus
  laneKey: string
  runId: string
  journalPath: string
  targetRunId?: string
  /** Inverse step names in the order they were applied (reverse completion order). */
  rolledBack: string[]
  failedInverse?: string
  error?: string
}

const KIND_ALIASES: Record<string, MigrateKind> = {
  herdr: "herdr",
  hc: "hc",
  opencode: "opencode",
  "open-code": "opencode",
  open_code: "opencode",
  // The lane-runtime local backend is an OpenCode host session.
  local: "opencode",
}

const LANE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Normalizes a kind string (case-insensitive, lane-runtime "local" alias included). */
export function normalizeMigrateKind(value: unknown): MigrateKind | undefined {
  if (typeof value !== "string") return undefined
  const key = value.trim().toLowerCase()
  return KIND_ALIASES[key]
}

export function isMigrateKind(value: unknown): value is MigrateKind {
  return normalizeMigrateKind(value) !== undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function strField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function isThenable(value: unknown): boolean {
  return isRecord(value) && typeof (value as { then?: unknown })["then"] === "function"
}

interface ValidatedPlanInput {
  laneKey: string
  from: MigrateKind
  to: MigrateKind
}

function validatePlanInput(input: MigratePlanInput): ValidatedPlanInput {
  const laneKey = typeof input?.laneKey === "string" ? input.laneKey.trim() : ""
  if (laneKey === "" || !LANE_KEY_PATTERN.test(laneKey) || laneKey.includes("..")) {
    throw new DoriSdkError("usage", `invalid laneKey: ${String(input?.laneKey)}`, {
      hint: "Pass a plain lane key (letters, digits, dot, underscore, dash; no path separators).",
    })
  }
  const from = normalizeMigrateKind(input.from)
  if (from === undefined) {
    throw new DoriSdkError("usage", `invalid source kind: ${String(input.from)}`, {
      hint: `Pass from as one of ${MIGRATE_KINDS.join(", ")}.`,
    })
  }
  const to = normalizeMigrateKind(input.to)
  if (to === undefined) {
    throw new DoriSdkError("usage", `invalid target kind: ${String(input.to)}`, {
      hint: `Pass to as one of ${MIGRATE_KINDS.join(", ")}.`,
    })
  }
  return { laneKey, from, to }
}

/**
 * Interprets a lane-port probe result as target availability. Booleans pass
 * through, probe-word strings treat gone/error as unavailable, and records
 * read `available` first, then the lane-runtime refusal shape (`ok: false`
 * with reason/error/hint), then a gone/error probe word. Anything else,
 * including null/undefined, is treated as available.
 */
export function migrateProbeAvailability(
  raw: unknown,
  kind?: MigrateKind,
): { available: boolean; reason?: string; word?: ProbeWord } {
  if (typeof raw === "boolean") {
    return raw ? { available: true } : { available: false, reason: "target backend unavailable" }
  }
  if (typeof raw === "string") {
    const word = raw.trim().toLowerCase()
    if (word === "gone" || word === "error" || word === "not_found" || word === "notfound") {
      return { available: false, reason: `probe reported ${word}`, word: word === "error" ? "error" : "gone" }
    }
    return { available: true }
  }
  if (!isRecord(raw)) return { available: true }

  if (typeof raw["available"] === "boolean") {
    const available = raw["available"] === true
    const reason = strField(raw, "reason", "error", "hint")
    return { available, ...(available ? {} : { reason: reason ?? "target backend unavailable" }) }
  }
  if (raw["ok"] === false) {
    const reason = strField(raw, "reason", "error", "hint") ?? "target backend unavailable"
    return { available: false, reason }
  }
  const wordRaw = strField(raw, "probe", "state", "word")
  if (wordRaw !== undefined) {
    const word = wordRaw.toLowerCase()
    if (word === "gone" || word === "error") {
      return { available: false, reason: `probe reported ${word}`, word }
    }
    return { available: true }
  }
  const attempts = raw["backendsTried"] ?? raw["backends"]
  if (kind !== undefined && Array.isArray(attempts)) {
    for (const attempt of attempts) {
      if (!isRecord(attempt)) continue
      const backend = strField(attempt, "backend", "kind")
      const mapped = backend !== undefined ? normalizeMigrateKind(backend) : undefined
      if (mapped === kind && attempt["available"] === false) {
        const reason = strField(attempt, "reason", "error", "hint") ?? "target backend unavailable"
        return { available: false, reason }
      }
    }
  }
  return { available: true }
}

function syncTargetAvailability(input: MigratePlanInput, to: MigrateKind): MigrateTargetAvailability {
  if (input.probe !== undefined) {
    const raw: unknown = input.probe(to)
    if (isThenable(raw)) {
      throw new DoriSdkError("usage", "migrate_plan probe returned an async result", {
        hint: "migrate_plan is pure and needs a synchronous probe; async probing belongs in migrate_run via the lane port.",
      })
    }
    return migrateProbeAvailability(raw, to)
  }
  if (input.availability !== undefined && Object.prototype.hasOwnProperty.call(input.availability, to)) {
    return input.availability[to] === true
      ? { available: true }
      : { available: false, reason: `availability map reports ${to} unavailable` }
  }
  return { available: true }
}

interface PlannedSubStep {
  step: string
  inverse: string | null
  reason: string
}

function plannedSubSteps(from: MigrateKind, to: MigrateKind, laneKey: string): PlannedSubStep[] {
  return [
    {
      step: "probe-target",
      inverse: null,
      reason: `probe ${to} target availability for lane ${laneKey}`,
    },
    {
      step: "capture-handoff",
      inverse: "discard-handoff",
      reason: `capture handoff brief from ${from} for lane ${laneKey}`,
    },
    {
      step: "stage-target",
      inverse: "unstage-target",
      reason: `stage lane ${laneKey} on ${to}`,
    },
    {
      step: "deliver-handoff",
      inverse: "retract-handoff",
      reason: `deliver handoff brief for lane ${laneKey} to ${to}`,
    },
    {
      step: "move-inbox-marker",
      inverse: "restore-inbox-marker",
      reason: `re-point queued inbox entries and move the forward marker to ${to}`,
    },
    {
      step: "verify-target",
      inverse: null,
      reason: `probe ${to} after delivery and confirm lane ${laneKey} is live`,
    },
  ]
}

/**
 * Pure migration planner. Same source and target kind yields one skip step;
 * an unavailable target (per the sync probe or availability map) yields one
 * defer step; otherwise the full sub-step sequence with rollback inverses.
 * Throws a usage DoriSdkError on invalid laneKey or kinds.
 */
export function migrate_plan(input: MigratePlanInput): MigratePlanStep[] {
  const { laneKey, from, to } = validatePlanInput(input)
  if (from === to) {
    return [
      {
        action: "skip",
        reason: `lane ${laneKey} is already on ${to}; source and target are the same kind`,
        target: to,
        from,
        laneKey,
        step: "migrate",
        inverse: null,
      },
    ]
  }
  const availability = syncTargetAvailability(input, to)
  if (!availability.available) {
    const detail = availability.reason !== undefined ? `: ${availability.reason}` : ""
    return [
      {
        action: "defer",
        reason: `target backend ${to} unavailable${detail}`,
        target: to,
        from,
        laneKey,
        step: "migrate",
        inverse: null,
      },
    ]
  }
  return plannedSubSteps(from, to, laneKey).map((sub) => ({
    action: "plan" as const,
    reason: sub.reason,
    target: to,
    from,
    laneKey,
    step: sub.step,
    inverse: sub.inverse,
  }))
}

export function migrateJournalPath(journalDir: string, laneKey: string): string {
  return join(journalDir, `${laneKey}.jsonl`)
}

function resolveJournalDir(deps: MigrateRunDeps): string | undefined {
  if (typeof deps.journalDir === "string" && deps.journalDir.trim() !== "") return deps.journalDir
  if (typeof deps.dataDir === "string" && deps.dataDir.trim() !== "") {
    return join(deps.dataDir, "dori", "migrations")
  }
  return undefined
}

function resolveInboxDir(deps: MigrateRunDeps): string {
  if (typeof deps.inboxDir === "string" && deps.inboxDir.trim() !== "") return deps.inboxDir
  const journalDir = resolveJournalDir(deps)
  if (journalDir !== undefined) return join(dirname(journalDir), "inbox")
  if (typeof deps.dataDir === "string" && deps.dataDir.trim() !== "") {
    return join(deps.dataDir, "dori", "inbox")
  }
  return join("dori", "inbox")
}

function readJournal(journalPath: string): MigrateJournalRecord[] {
  return readJsonlFirstCloseWins<MigrateJournalRecord>(journalPath)
}

/** Reads the migration journal for one lane (missing file gives []). */
export function readMigrateJournal(deps: MigrateRunDeps, laneKey: string): MigrateJournalRecord[] {
  const journalDir = resolveJournalDir(deps)
  if (journalDir === undefined) return []
  return readJournal(migrateJournalPath(journalDir, laneKey))
}

function appendRecord(journalPath: string, record: MigrateJournalRecord): void {
  appendJsonlFirstCloseWins(journalPath, record)
}

function journalHasMovedMarker(records: readonly MigrateJournalRecord[]): boolean {
  let moved = false
  for (const record of records) {
    if (record.type === "step" && record.step === "move-inbox-marker" && record.status === "done") {
      moved = true
    }
    if (record.type === "rollback" && record.step === "move-inbox-marker" && record.status === "done") {
      moved = false
    }
  }
  return moved
}

// ---------------------------------------------------------------------------
// Filesystem default inbox port (sibling `inbox/` dir)
// ---------------------------------------------------------------------------

function inboxEntriesPath(inboxDir: string, laneKey: string): string {
  return join(inboxDir, `${laneKey}.jsonl`)
}

function inboxMarkerPath(inboxDir: string, laneKey: string): string {
  return join(inboxDir, `${laneKey}.forward.json`)
}

function readInboxEntries(inboxDir: string, laneKey: string): Record<string, unknown>[] {
  const path = inboxEntriesPath(inboxDir, laneKey)
  if (!existsSync(path)) return []
  let text = ""
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return []
  }
  const out: Record<string, unknown>[] = []
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed === "") continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed)) out.push(parsed)
    } catch {
      continue
    }
  }
  return out
}

function writeInboxEntries(inboxDir: string, laneKey: string, entries: readonly Record<string, unknown>[]): void {
  mkdirSync(inboxDir, { recursive: true })
  const body = entries.map((entry) => JSON.stringify(entry)).join("\n")
  writeFileSync(inboxEntriesPath(inboxDir, laneKey), body === "" ? "" : `${body}\n`, "utf8")
}

function omitKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(record)) {
    if (field !== key) out[field] = value
  }
  return out
}

function fsMoveForwardMarker(
  deps: MigrateRunDeps,
  input: { laneKey: string; from: MigrateKind; to: MigrateKind },
): { moved: boolean; count: number } {
  const inboxDir = resolveInboxDir(deps)
  const entries = readInboxEntries(inboxDir, input.laneKey)
  const markerPath = inboxMarkerPath(inboxDir, input.laneKey)
  if (existsSync(markerPath)) return { moved: false, count: entries.length }
  const repointed = entries.map((entry) => ({
    ...entry,
    kind: input.to,
    target: input.to,
    migratedFrom: input.from,
  }))
  if (repointed.length > 0 || existsSync(inboxEntriesPath(inboxDir, input.laneKey))) {
    writeInboxEntries(inboxDir, input.laneKey, repointed)
  }
  mkdirSync(inboxDir, { recursive: true })
  atomicWriteJson(markerPath, {
    laneKey: input.laneKey,
    from: input.from,
    to: input.to,
    count: repointed.length,
    movedAt: new Date((deps.now ?? Date.now)()).toISOString(),
  })
  return { moved: true, count: repointed.length }
}

function fsRestoreForwardMarker(
  deps: MigrateRunDeps,
  input: { laneKey: string; from: MigrateKind; to: MigrateKind },
): void {
  const inboxDir = resolveInboxDir(deps)
  const markerPath = inboxMarkerPath(inboxDir, input.laneKey)
  if (existsSync(markerPath)) rmSync(markerPath, { force: true })
  const entries = readInboxEntries(inboxDir, input.laneKey)
  if (entries.length === 0) return
  const restored = entries.map((entry) =>
    entry["migratedFrom"] === input.from
      ? { ...omitKey(entry, "migratedFrom"), kind: input.from, target: input.from }
      : entry,
  )
  writeInboxEntries(inboxDir, input.laneKey, restored)
}

async function dispatchMarkerMove(
  deps: MigrateRunDeps,
  input: { laneKey: string; from: MigrateKind; to: MigrateKind },
): Promise<{ moved: boolean; count: number }> {
  if (deps.inboxPort?.moveForwardMarker !== undefined) {
    let entries: readonly Record<string, unknown>[] = []
    if (deps.inboxPort.listQueued !== undefined) {
      const listed = await deps.inboxPort.listQueued(input.laneKey)
      entries = Array.isArray(listed) ? listed : []
    }
    const result = await deps.inboxPort.moveForwardMarker({ ...input, entries })
    return { moved: result?.moved === true, count: typeof result?.count === "number" ? result.count : entries.length }
  }
  return fsMoveForwardMarker(deps, input)
}

async function dispatchMarkerRestore(
  deps: MigrateRunDeps,
  input: { laneKey: string; from: MigrateKind; to: MigrateKind },
): Promise<void> {
  if (deps.inboxPort?.restoreForwardMarker !== undefined) {
    let entries: readonly Record<string, unknown>[] = []
    if (deps.inboxPort.listQueued !== undefined) {
      const listed = await deps.inboxPort.listQueued(input.laneKey)
      entries = Array.isArray(listed) ? listed : []
    }
    await deps.inboxPort.restoreForwardMarker({ ...input, entries })
    return
  }
  fsRestoreForwardMarker(deps, input)
}

// ---------------------------------------------------------------------------
// Lane port dispatch
// ---------------------------------------------------------------------------

function executionInput(
  validated: ValidatedPlanInput,
  step: MigratePlanStep,
  rollback = false,
  stepName?: string,
): MigrateStepExecutionInput {
  const name = stepName ?? step.step
  return {
    laneKey: validated.laneKey,
    from: validated.from,
    to: validated.to,
    kind: name === "capture-handoff" ? validated.from : validated.to,
    step: name,
    inverse: step.inverse,
    ...(rollback ? { rollback: true } : {}),
  }
}

async function dispatchDeliver(deps: MigrateRunDeps, input: MigrateStepExecutionInput): Promise<void> {
  const port = deps.lanePort
  if (port?.deliver !== undefined) {
    await port.deliver(input)
    return
  }
  if (port?.executeStep !== undefined) {
    await port.executeStep(input)
    return
  }
  throw new Error(`lane port exposes no deliver or executeStep for step ${input.step}`)
}

async function dispatchRollbackStep(
  deps: MigrateRunDeps,
  input: MigrateStepExecutionInput,
): Promise<void> {
  const port = deps.lanePort
  if (port?.rollbackStep !== undefined) {
    await port.rollbackStep(input)
    return
  }
  if (port?.deliver !== undefined) {
    await port.deliver(input)
    return
  }
  if (port?.executeStep !== undefined) {
    await port.executeStep(input)
    return
  }
  throw new Error(`lane port exposes no rollbackStep, deliver, or executeStep for inverse ${input.step}`)
}

type StepDispatch =
  | { outcome: "done"; movedMarker?: boolean; count?: number }
  | { outcome: "deferred"; reason: string }

async function dispatchStep(deps: MigrateRunDeps, validated: ValidatedPlanInput, step: MigratePlanStep): Promise<StepDispatch> {
  const port = deps.lanePort
  if (step.step === "probe-target") {
    if (port?.probe !== undefined) {
      const raw = await port.probe({ laneKey: validated.laneKey, kind: validated.to })
      const availability = migrateProbeAvailability(raw, validated.to)
      if (!availability.available) {
        return { outcome: "deferred", reason: availability.reason ?? `target backend ${validated.to} unavailable` }
      }
    }
    return { outcome: "done" }
  }
  if (step.step === "verify-target") {
    if (port?.probe !== undefined) {
      const raw = await port.probe({ laneKey: validated.laneKey, kind: validated.to })
      const availability = migrateProbeAvailability(raw, validated.to)
      if (!availability.available) {
        throw new Error(
          `verify-target failed: ${validated.to} probe reported unavailable${availability.reason !== undefined ? ` (${availability.reason})` : ""}`,
        )
      }
      return { outcome: "done" }
    }
    await dispatchDeliver(deps, executionInput(validated, step))
    return { outcome: "done" }
  }
  if (step.step === "move-inbox-marker") {
    const moved = await dispatchMarkerMove(deps, {
      laneKey: validated.laneKey,
      from: validated.from,
      to: validated.to,
    })
    return { outcome: "done", movedMarker: moved.moved, count: moved.count }
  }
  await dispatchDeliver(deps, executionInput(validated, step))
  return { outcome: "done" }
}

// ---------------------------------------------------------------------------
// migrate_run
// ---------------------------------------------------------------------------

/**
 * Executes a migration plan through the injected lane port, journaling every
 * transition to `<journalDir>/<laneKey>.jsonl` (plan/start/step/fail/rollback/
 * done records via the kernel JSONL writer). A mid-run failure leaves the
 * journal at the failing step and returns exitCode 3 (rollbackNeeded) with
 * the completed steps listed; call rollback() to replay their inverses in
 * reverse. A deferred target (async probe unavailable) executes nothing and
 * also returns exitCode 3 with status "deferred".
 */
export async function migrate_run(deps: MigrateRunDeps, input: MigrateRunInput): Promise<MigrateRunResult> {
  const now = deps.now ?? Date.now
  const runId =
    typeof input?.runId === "string" && input.runId.trim() !== "" ? input.runId.trim() : randomUUID()
  const rawLaneKey = typeof input?.laneKey === "string" ? input.laneKey.trim() : String(input?.laneKey ?? "")
  const rawFrom = typeof input?.from === "string" ? input.from.trim() : String(input?.from ?? "")
  const rawTo = typeof input?.to === "string" ? input.to.trim() : String(input?.to ?? "")
  const journalDir = resolveJournalDir(deps)
  const journalPath =
    journalDir !== undefined && LANE_KEY_PATTERN.test(rawLaneKey) && !rawLaneKey.includes("..")
      ? migrateJournalPath(journalDir, rawLaneKey)
      : ""

  let validated: ValidatedPlanInput
  let steps: MigratePlanStep[]
  try {
    validated = validatePlanInput(input)
    steps = migrate_plan(input)
  } catch (err) {
    const message = errorText(err)
    if (err instanceof DoriSdkError && err.kind === "usage") {
      return {
        ok: false,
        exitCode: MIGRATE_EXIT.usage,
        status: "usage",
        laneKey: rawLaneKey,
        from: rawFrom,
        to: rawTo,
        runId,
        journalPath,
        steps: [],
        completedSteps: [],
        stepOutcomes: [],
        error: message,
      }
    }
    throw err
  }

  if (journalPath === "") {
    return {
      ok: false,
      exitCode: MIGRATE_EXIT.usage,
      status: "usage",
      laneKey: validated.laneKey,
      from: validated.from,
      to: validated.to,
      runId,
      journalPath,
      steps,
      completedSteps: [],
      stepOutcomes: [],
      error: "migrate_run requires journalDir (or dataDir) to journal the migration",
    }
  }

  const base = { laneKey: validated.laneKey, from: validated.from, to: validated.to, runId }
  const at = (): string => new Date(now()).toISOString()
  appendRecord(journalPath, { ...base, type: "plan", at: at(), steps })

  const first = steps[0]
  if (first !== undefined && first.action === "defer") {
    appendRecord(journalPath, {
      ...base,
      type: "done",
      at: at(),
      step: first.step,
      action: "defer",
      status: "deferred",
      reason: first.reason,
      target: validated.to,
    })
    return {
      ok: false,
      exitCode: MIGRATE_EXIT.rollbackNeeded,
      status: "deferred",
      laneKey: validated.laneKey,
      from: validated.from,
      to: validated.to,
      runId,
      journalPath,
      steps,
      completedSteps: [],
      stepOutcomes: [{ step: first.step, status: "deferred", reason: first.reason }],
      deferredStep: first.step,
      error: first.reason,
    }
  }

  appendRecord(journalPath, { ...base, type: "start", at: at() })

  if (first !== undefined && first.action === "skip") {
    appendRecord(journalPath, {
      ...base,
      type: "done",
      at: at(),
      step: first.step,
      action: "skip",
      status: "skipped",
      reason: first.reason,
      target: validated.to,
    })
    return {
      ok: true,
      exitCode: MIGRATE_EXIT.ok,
      status: "skipped",
      laneKey: validated.laneKey,
      from: validated.from,
      to: validated.to,
      runId,
      journalPath,
      steps,
      completedSteps: [],
      stepOutcomes: [{ step: first.step, status: "skipped", reason: first.reason }],
    }
  }

  const port = deps.lanePort
  if (port?.resolve !== undefined) {
    try {
      const resolved: unknown = await port.resolve({ laneKey: validated.laneKey })
      if (resolved === null || resolved === undefined) {
        const reason = `lane ${validated.laneKey} not found on ${validated.from}`
        appendRecord(journalPath, {
          ...base,
          type: "fail",
          at: at(),
          step: "resolve",
          status: "failed",
          reason,
          target: validated.to,
        })
        return {
          ok: false,
          exitCode: MIGRATE_EXIT.rollbackNeeded,
          status: "failed",
          laneKey: validated.laneKey,
          from: validated.from,
          to: validated.to,
          runId,
          journalPath,
          steps,
          completedSteps: [],
          stepOutcomes: [],
          failedStep: "resolve",
          error: reason,
        }
      }
    } catch (err) {
      const reason = `lane resolve failed: ${errorText(err)}`
      appendRecord(journalPath, {
        ...base,
        type: "fail",
        at: at(),
        step: "resolve",
        status: "failed",
        reason,
        target: validated.to,
      })
      return {
        ok: false,
        exitCode: MIGRATE_EXIT.rollbackNeeded,
        status: "failed",
        laneKey: validated.laneKey,
        from: validated.from,
        to: validated.to,
        runId,
        journalPath,
        steps,
        completedSteps: [],
        stepOutcomes: [],
        failedStep: "resolve",
        error: reason,
      }
    }
  }

  const markerAlreadyMoved = journalHasMovedMarker(readJournal(journalPath))
  const completedSteps: string[] = []
  const stepOutcomes: MigrateStepOutcome[] = []
  let movedMarker = false

  for (const step of steps) {
    if (step.step === "move-inbox-marker" && markerAlreadyMoved) {
      const reason = "forward marker already moved for this lane; inbox not re-moved"
      appendRecord(journalPath, {
        ...base,
        type: "step",
        at: at(),
        step: step.step,
        inverse: step.inverse,
        action: step.action,
        status: "skipped",
        reason,
        target: step.target,
      })
      stepOutcomes.push({ step: step.step, status: "skipped", reason })
      completedSteps.push(step.step)
      continue
    }
    try {
      const dispatched = await dispatchStep(deps, validated, step)
      if (dispatched.outcome === "deferred") {
        appendRecord(journalPath, {
          ...base,
          type: "step",
          at: at(),
          step: step.step,
          inverse: step.inverse,
          action: step.action,
          status: "deferred",
          reason: dispatched.reason,
          target: step.target,
        })
        appendRecord(journalPath, {
          ...base,
          type: "done",
          at: at(),
          step: step.step,
          action: "defer",
          status: "deferred",
          reason: dispatched.reason,
          target: step.target,
        })
        stepOutcomes.push({ step: step.step, status: "deferred", reason: dispatched.reason })
        return {
          ok: false,
          exitCode: MIGRATE_EXIT.rollbackNeeded,
          status: "deferred",
          laneKey: validated.laneKey,
          from: validated.from,
          to: validated.to,
          runId,
          journalPath,
          steps,
          completedSteps,
          stepOutcomes,
          deferredStep: step.step,
          movedMarker,
          error: dispatched.reason,
        }
      }
      if (dispatched.movedMarker !== undefined) movedMarker = dispatched.movedMarker
      appendRecord(journalPath, {
        ...base,
        type: "step",
        at: at(),
        step: step.step,
        inverse: step.inverse,
        action: step.action,
        status: "done",
        target: step.target,
        ...(dispatched.count !== undefined ? { details: { moved: dispatched.movedMarker === true, count: dispatched.count } } : {}),
      })
      completedSteps.push(step.step)
      stepOutcomes.push({ step: step.step, status: "done" })
    } catch (err) {
      const reason = errorText(err)
      appendRecord(journalPath, {
        ...base,
        type: "fail",
        at: at(),
        step: step.step,
        inverse: step.inverse,
        action: step.action,
        status: "failed",
        reason,
        target: step.target,
      })
      return {
        ok: false,
        exitCode: MIGRATE_EXIT.rollbackNeeded,
        status: "failed",
        laneKey: validated.laneKey,
        from: validated.from,
        to: validated.to,
        runId,
        journalPath,
        steps,
        completedSteps,
        stepOutcomes,
        failedStep: step.step,
        movedMarker,
        error: reason,
      }
    }
  }

  appendRecord(journalPath, {
    ...base,
    type: "done",
    at: at(),
    status: "done",
    target: validated.to,
    details: { movedMarker },
  })
  return {
    ok: true,
    exitCode: MIGRATE_EXIT.ok,
    status: "done",
    laneKey: validated.laneKey,
    from: validated.from,
    to: validated.to,
    runId,
    journalPath,
    steps,
    completedSteps,
    stepOutcomes,
    movedMarker,
  }
}

// ---------------------------------------------------------------------------
// rollback
// ---------------------------------------------------------------------------

export interface MigrateRollbackInput {
  laneKey: string
  /** Run to undo. Defaults to the most recent started run in the journal. */
  targetRunId?: string
  /** Run id recorded on the rollback journal records; random when absent. */
  runId?: string
}

/**
 * Replays the inverse steps of the most recent journal run in reverse
 * completion order through the lane port (rollbackStep, else deliver, else
 * executeStep) and the inbox port for the forward-marker inverse. Each
 * replay appends a rollback journal record. Inverses already recorded for
 * the target run are not replayed again. Read-only steps (null inverse)
 * have nothing to undo and are skipped.
 */
export async function rollback(deps: MigrateRunDeps, input: MigrateRollbackInput): Promise<MigrateRollbackResult> {
  const now = deps.now ?? Date.now
  const runId =
    typeof input?.runId === "string" && input.runId.trim() !== "" ? input.runId.trim() : randomUUID()
  const laneKey = typeof input?.laneKey === "string" ? input.laneKey.trim() : ""
  const journalDir = resolveJournalDir(deps)
  const journalPath =
    journalDir !== undefined && LANE_KEY_PATTERN.test(laneKey) && !laneKey.includes("..")
      ? migrateJournalPath(journalDir, laneKey)
      : ""

  if (laneKey === "" || !LANE_KEY_PATTERN.test(laneKey) || laneKey.includes("..")) {
    return {
      ok: false,
      exitCode: MIGRATE_EXIT.usage,
      status: "usage",
      laneKey,
      runId,
      journalPath: "",
      rolledBack: [],
      error: `invalid laneKey: ${String(input?.laneKey)}`,
    }
  }
  if (journalPath === "") {
    return {
      ok: false,
      exitCode: MIGRATE_EXIT.usage,
      status: "usage",
      laneKey,
      runId,
      journalPath,
      rolledBack: [],
      error: "rollback requires journalDir (or dataDir) to read the migration journal",
    }
  }

  const records = readJournal(journalPath)
  const at = (): string => new Date(now()).toISOString()

  let targetRunId = typeof input.targetRunId === "string" && input.targetRunId.trim() !== "" ? input.targetRunId.trim() : undefined
  if (targetRunId === undefined) {
    for (let i = records.length - 1; i >= 0; i--) {
      const record = records[i]
      if (record !== undefined && record.type === "start") {
        targetRunId = record.runId
        break
      }
    }
  }
  if (targetRunId === undefined) {
    return {
      ok: true,
      exitCode: MIGRATE_EXIT.ok,
      status: "nothing-to-rollback",
      laneKey,
      runId,
      journalPath,
      rolledBack: [],
    }
  }

  const targetRecords = records.filter((record) => record.runId === targetRunId)
  const firstTarget = targetRecords[0]
  const from = firstTarget?.from
  const to = firstTarget?.to
  if (from === undefined || to === undefined) {
    return {
      ok: true,
      exitCode: MIGRATE_EXIT.ok,
      status: "nothing-to-rollback",
      laneKey,
      runId,
      journalPath,
      targetRunId,
      rolledBack: [],
    }
  }
  const validated: ValidatedPlanInput = { laneKey, from, to }

  const alreadyRolled = new Set<string>()
  for (const record of records) {
    if (record.type === "rollback" && record.targetRunId === targetRunId && record.status === "done" && record.step !== undefined) {
      alreadyRolled.add(record.step)
    }
  }

  interface InverseWork {
    step: string
    inverse: string
  }
  const work: InverseWork[] = []
  for (const record of targetRecords) {
    if (
      record.type === "step" &&
      record.status === "done" &&
      record.step !== undefined &&
      typeof record.inverse === "string" &&
      record.inverse !== "" &&
      !alreadyRolled.has(record.step)
    ) {
      work.push({ step: record.step, inverse: record.inverse })
    }
  }
  work.reverse()

  const rolledBack: string[] = []
  for (const item of work) {
    const inverseStep: MigratePlanStep = {
      action: "plan",
      reason: `rollback inverse ${item.inverse} for step ${item.step}`,
      target: to,
      from,
      laneKey,
      step: item.inverse,
      inverse: null,
    }
    try {
      if (item.step === "move-inbox-marker" && item.inverse === "restore-inbox-marker") {
        await dispatchMarkerRestore(deps, { laneKey, from, to })
      } else {
        await dispatchRollbackStep(deps, executionInput(validated, inverseStep, true, item.inverse))
      }
      appendRecord(journalPath, {
        type: "rollback",
        laneKey,
        from,
        to,
        runId,
        at: at(),
        step: item.step,
        inverse: item.inverse,
        status: "done",
        targetRunId,
        target: to,
      })
      rolledBack.push(item.inverse)
    } catch (err) {
      const reason = errorText(err)
      appendRecord(journalPath, {
        type: "rollback",
        laneKey,
        from,
        to,
        runId,
        at: at(),
        step: item.step,
        inverse: item.inverse,
        status: "failed",
        reason,
        targetRunId,
        target: to,
      })
      return {
        ok: false,
        exitCode: MIGRATE_EXIT.rollbackNeeded,
        status: "failed",
        laneKey,
        runId,
        journalPath,
        targetRunId,
        rolledBack,
        failedInverse: item.inverse,
        error: reason,
      }
    }
  }

  return {
    ok: true,
    exitCode: MIGRATE_EXIT.ok,
    status: rolledBack.length > 0 ? "rolled-back" : "nothing-to-rollback",
    laneKey,
    runId,
    journalPath,
    targetRunId,
    rolledBack,
  }
}
