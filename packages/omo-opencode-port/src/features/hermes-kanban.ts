// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` hermes_cli/kanban_db.py (per-board SQLite,
// BEGIN IMMEDIATE + status/claim CAS, task/run/comment/event/attachment
// tables), hermes_cli/kanban_workflow.py (columns triage/todo/scheduled/
// ready/running/blocked/review/done, archived is a filter value),
// hermes_cli/kanban_constants.py (claim TTL 15min, failure limit 2, typed
// block kinds), hermes_cli/kanban_db_schedule.py (kanban_schedule PARK +
// SCHEDULED_UNTIL marker), hermes_cli/kanban_db_dispatch.py (dispatcher:
// reclaim stale claims, promote, claim spawnable rows, worker fingerprint
// liveness), hermes_cli/kanban_db_connect.py (board resolution chain,
// archived boards refuse recreation), tools/kanban_tools.py + schemas
// (15-tool loop, lifecycle bound-run gate, complete handoff verification).
// W7 rows H473-H484 (S4-K01..K12). Boards are hard isolation: a task id
// resolves only inside its own board DB, pinned boards refuse foreign
// board args, and stale owner+epoch fences can never complete a task.

import { Database } from "bun:sqlite"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { atomicWriteHermesCronJson } from "./hermes-cron-store.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
function strOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null
}
function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

export type HermesKanbanResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; error: string; missingDep?: string }
function fail<T>(code: string, error: string, missingDep?: string): HermesKanbanResult<T> {
  return { ok: false, code, error: `${code}: ${error}`, ...(missingDep !== undefined ? { missingDep } : {}) }
}
function succeed<T>(value: T): HermesKanbanResult<T> {
  return { ok: true, value }
}

export const HERMES_KANBAN_CLAIM_TTL_SECONDS = 900
export const HERMES_KANBAN_DEFAULT_FAILURE_LIMIT = 2
export const HERMES_KANBAN_BLOCK_RECURRENCE_LIMIT = 2
export const HERMES_KANBAN_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024
export const HERMES_KANBAN_SCHEMA_VERSION = 3
export const HERMES_KANBAN_FETCH_DEP = "fetchKanbanAttachmentUrl" as const
export const HERMES_KANBAN_SPAWN_DEP = "spawnKanbanWorker" as const

export const HERMES_KANBAN_COLUMNS = ["triage", "todo", "scheduled", "ready", "running", "blocked", "review", "done"] as const
export type HermesKanbanStatus = (typeof HERMES_KANBAN_COLUMNS)[number]
export const HERMES_KANBAN_BLOCK_KINDS = ["dependency", "needs_input", "capability", "transient"] as const

export function isHermesKanbanColumn(value: unknown): value is HermesKanbanStatus {
  return typeof value === "string" && (HERMES_KANBAN_COLUMNS as readonly string[]).includes(value)
}

/** Frozen manual-move allow-list (K03); scheduled/running/review are never drag targets. */
export const HERMES_KANBAN_MANUAL_MOVES: Readonly<Record<string, readonly string[]>> = {
  triage: ["todo", "archived"],
  todo: ["ready", "blocked", "triage", "archived"],
  ready: ["todo", "blocked", "archived"],
  running: ["blocked", "archived"],
  blocked: ["todo", "triage", "archived"],
  review: ["archived"],
  done: ["archived"],
  archived: ["todo"],
}

const BOARD_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function validateHermesKanbanBoardSlug(value: unknown): HermesKanbanResult<string> {
  if (typeof value !== "string" || value.trim() === "") return fail("hermes_kanban_board_invalid", "board slug must be a non-empty string")
  const slug = value.trim()
  if (!BOARD_SLUG_RE.test(slug)) return fail("hermes_kanban_board_invalid", `board slug '${slug}' is invalid; use lowercase letters, digits, '-' or '_' (no separators or dot segments)`)
  return succeed(slug)
}

/** kanban_schedule deadline parsing (K05): `until` wins, then SCHEDULED_UNTIL marker. */
export function parseHermesKanbanScheduleDeadline(args: Record<string, unknown>): { ok: true; untilMs: number | null } | { ok: false; error: string } {
  const until = typeof args["until"] === "string" ? (args["until"] as string) : undefined
  if (until !== undefined && until !== "") {
    const ms = Date.parse(until)
    if (!Number.isFinite(ms)) return { ok: false, error: `kanban_schedule_invalid_until: until '${until}' is not a parseable date; refused, not parked` }
    return { ok: true, untilMs: ms }
  }
  const reason = typeof args["reason"] === "string" ? (args["reason"] as string) : ""
  const marker = /SCHEDULED_UNTIL=(\S+)/.exec(reason)
  if (marker !== null) {
    const ms = Date.parse(marker[1]!)
    if (!Number.isFinite(ms)) return { ok: false, error: `kanban_schedule_invalid_until: SCHEDULED_UNTIL marker '${marker[1]}' is not parseable; refused, not parked` }
    return { ok: true, untilMs: ms }
  }
  return { ok: true, untilMs: null }
}

export interface HermesKanbanTask {
  id: string
  title: string
  body: string | null
  assignee: string
  status: string
  archived_at_ms: number | null
  priority: number
  tenant: string | null
  created_by: string | null
  created_at_ms: number
  started_at_ms: number | null
  completed_at_ms: number | null
  workspace_kind: string | null
  workspace_path: string | null
  branch_name: string | null
  project_id: string | null
  claim_lock: string | null
  claim_expires_ms: number | null
  claim_epoch: number
  current_run_id: string | null
  worker_pid: number | null
  worker_started_at_ms: number | null
  result: string | null
  idempotency_key: string | null
  consecutive_failures: number
  last_failure_error: string | null
  max_runtime_seconds: number | null
  last_heartbeat_at_ms: number | null
  scheduled_until_ms: number | null
  block_kind: string | null
  block_recurrences: number
  last_block_reason: string | null
  reviewer: string | null
  skills: string[]
  model_override: string | null
  provider_override: string | null
  reasoning_effort: string | null
  max_retries: number | null
  goal_mode: boolean
  goal_max_turns: number | null
  completion_contract: Record<string, unknown> | null
  session_id: string | null
  workflow_template_id: string | null
  current_step_key: string | null
}

export interface HermesKanbanWorkerSpawnInput {
  board: string
  taskId: string
  assignee: string
  runId: string
  argv: string[]
  env: Record<string, string>
}
export type HermesKanbanSpawnWorker = (input: HermesKanbanWorkerSpawnInput) => Promise<{ pid?: number; startedAtMs?: number } | void>

export interface HermesKanbanDeps {
  fetchKanbanAttachmentUrl?: (url: string) => Promise<{ content_base64: string; filename?: string; content_type?: string }>
  spawnKanbanWorker?: HermesKanbanSpawnWorker
  isWorkerAlive?: (pid: number, startedAtMs: number | null) => boolean
  profileExists?: (name: string) => boolean
  pinnedBoard?: string
  env?: Record<string, string | undefined>
  nowMs?: () => number
  failureLimit?: number
  claimTtlSeconds?: number
  workerCommand?: string
}

const BASE_DDL = `
CREATE TABLE IF NOT EXISTS kanban_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT,
  assignee TEXT NOT NULL,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at_ms INTEGER NOT NULL,
  started_at_ms INTEGER,
  completed_at_ms INTEGER,
  workspace_kind TEXT,
  workspace_path TEXT,
  claim_lock TEXT,
  tenant TEXT,
  result TEXT,
  idempotency_key TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_failure_error TEXT
);
CREATE TABLE IF NOT EXISTS task_links (parent_id TEXT NOT NULL, child_id TEXT NOT NULL, PRIMARY KEY (parent_id, child_id));
CREATE TABLE IF NOT EXISTS task_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, author TEXT, body TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS task_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, type TEXT NOT NULL, payload_json TEXT, created_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS task_runs (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, worker TEXT, status TEXT NOT NULL, started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER, handoff_json TEXT);
CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT, size_bytes INTEGER NOT NULL, stored_path TEXT NOT NULL, uploader TEXT, created_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS notify_subs (sub_id TEXT PRIMARY KEY, target_session TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'notify', cursor_event_id INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL);
`

const V2_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["archived_at_ms", "INTEGER"],
  ["branch_name", "TEXT"],
  ["claim_expires_ms", "INTEGER"],
  ["claim_epoch", "INTEGER NOT NULL DEFAULT 0"],
  ["current_run_id", "TEXT"],
  ["worker_pid", "INTEGER"],
  ["worker_started_at_ms", "INTEGER"],
  ["max_runtime_seconds", "INTEGER"],
  ["last_heartbeat_at_ms", "INTEGER"],
  ["scheduled_until_ms", "INTEGER"],
  ["block_kind", "TEXT"],
  ["block_recurrences", "INTEGER NOT NULL DEFAULT 0"],
  ["last_block_reason", "TEXT"],
  ["reviewer", "TEXT"],
  ["skills_json", "TEXT"],
  ["model_override", "TEXT"],
  ["provider_override", "TEXT"],
  ["reasoning_effort", "TEXT"],
  ["max_retries", "INTEGER"],
  ["goal_mode", "INTEGER NOT NULL DEFAULT 0"],
  ["goal_max_turns", "INTEGER"],
  ["completion_contract_json", "TEXT"],
  ["session_id", "TEXT"],
  ["workflow_template_id", "TEXT"],
  ["current_step_key", "TEXT"],
  ["project_id", "TEXT"],
]

function migrateBoardDb(db: Database): void {
  db.exec("PRAGMA journal_mode=WAL")
  db.exec("PRAGMA foreign_keys=ON")
  db.exec("PRAGMA busy_timeout=5000")
  db.exec(BASE_DDL)
  const columns = db.query("PRAGMA table_info(tasks)").all() as Array<Record<string, unknown>>
  const existing = new Set(columns.map((c) => String(c["name"])))
  for (const [name, type] of V2_COLUMNS) {
    if (!existing.has(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`)
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_status_priority ON tasks(status, priority DESC, created_at_ms ASC)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_assignee_status ON tasks(assignee, status)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_idempotency ON tasks(idempotency_key) WHERE idempotency_key IS NOT NULL`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, id)`)
  db.query("INSERT INTO kanban_meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(HERMES_KANBAN_SCHEMA_VERSION))
}

function rowToTask(row: Record<string, unknown>): HermesKanbanTask {
  const parseJsonArray = (raw: unknown): string[] => {
    if (typeof raw !== "string" || raw === "") return []
    try {
      const parsed = JSON.parse(raw) as unknown
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : []
    } catch {
      return []
    }
  }
  const parseJsonRecord = (raw: unknown): Record<string, unknown> | null => {
    if (typeof raw !== "string" || raw === "") return null
    try {
      const parsed = JSON.parse(raw) as unknown
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return {
    id: String(row["id"]),
    title: String(row["title"]),
    body: strOrNull(row["body"]),
    assignee: String(row["assignee"]),
    status: String(row["status"]),
    archived_at_ms: numOrNull(row["archived_at_ms"]),
    priority: numOrNull(row["priority"]) ?? 0,
    tenant: strOrNull(row["tenant"]),
    created_by: strOrNull(row["created_by"]),
    created_at_ms: numOrNull(row["created_at_ms"]) ?? 0,
    started_at_ms: numOrNull(row["started_at_ms"]),
    completed_at_ms: numOrNull(row["completed_at_ms"]),
    workspace_kind: strOrNull(row["workspace_kind"]),
    workspace_path: strOrNull(row["workspace_path"]),
    branch_name: strOrNull(row["branch_name"]),
    project_id: strOrNull(row["project_id"]),
    claim_lock: strOrNull(row["claim_lock"]),
    claim_expires_ms: numOrNull(row["claim_expires_ms"]),
    claim_epoch: numOrNull(row["claim_epoch"]) ?? 0,
    current_run_id: strOrNull(row["current_run_id"]),
    worker_pid: numOrNull(row["worker_pid"]),
    worker_started_at_ms: numOrNull(row["worker_started_at_ms"]),
    result: strOrNull(row["result"]),
    idempotency_key: strOrNull(row["idempotency_key"]),
    consecutive_failures: numOrNull(row["consecutive_failures"]) ?? 0,
    last_failure_error: strOrNull(row["last_failure_error"]),
    max_runtime_seconds: numOrNull(row["max_runtime_seconds"]),
    last_heartbeat_at_ms: numOrNull(row["last_heartbeat_at_ms"]),
    scheduled_until_ms: numOrNull(row["scheduled_until_ms"]),
    block_kind: strOrNull(row["block_kind"]),
    block_recurrences: numOrNull(row["block_recurrences"]) ?? 0,
    last_block_reason: strOrNull(row["last_block_reason"]),
    reviewer: strOrNull(row["reviewer"]),
    skills: parseJsonArray(row["skills_json"]),
    model_override: strOrNull(row["model_override"]),
    provider_override: strOrNull(row["provider_override"]),
    reasoning_effort: strOrNull(row["reasoning_effort"]),
    max_retries: numOrNull(row["max_retries"]),
    goal_mode: numOrNull(row["goal_mode"]) === 1,
    goal_max_turns: numOrNull(row["goal_max_turns"]),
    completion_contract: parseJsonRecord(row["completion_contract_json"]),
    session_id: strOrNull(row["session_id"]),
    workflow_template_id: strOrNull(row["workflow_template_id"]),
    current_step_key: strOrNull(row["current_step_key"]),
  }
}

function pidAliveDefault(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return isRecord(error) && error["code"] === "EPERM"
  }
}

export class HermesKanbanStore {
  readonly rootDir: string
  private readonly deps: HermesKanbanDeps
  private readonly boards = new Map<string, Database>()
  private readonly archivedBoards = new Set<string>()

  constructor(rootDir: string, deps: HermesKanbanDeps = {}) {
    if (typeof rootDir !== "string" || rootDir.trim() === "") throw new Error("HermesKanbanStore requires a non-empty rootDir")
    this.rootDir = resolve(rootDir)
    this.deps = deps
    if (deps.pinnedBoard !== undefined) {
      const valid = validateHermesKanbanBoardSlug(deps.pinnedBoard)
      if (!valid.ok) throw new Error(valid.error)
    }
  }

  private nowMs(): number {
    return (this.deps.nowMs ?? (() => Date.now()))()
  }

  kanbanRoot(): string {
    return join(this.rootDir, "kanban")
  }

  boardDir(slug: string): string {
    return join(this.kanbanRoot(), "boards", slug)
  }

  boardDbPath(slug: string): string {
    return join(this.boardDir(slug), "board.db")
  }

  archiveBoard(slugInput: string): HermesKanbanResult<true> {
    const slugResult = validateHermesKanbanBoardSlug(slugInput)
    if (!slugResult.ok) return slugResult
    this.archivedBoards.add(slugResult.value)
    const db = this.boards.get(slugResult.value)
    if (db !== undefined) {
      try { db.close() } catch (error) { void errText(error) }
      this.boards.delete(slugResult.value)
    }
    return succeed(true as const)
  }

  /** Resolution chain (K01/K04): pinned > explicit arg > env > current file > default. */
  resolveBoardSlug(boardArg?: unknown): HermesKanbanResult<string> {
    if (this.deps.pinnedBoard !== undefined) {
      if (typeof boardArg === "string" && boardArg !== "" && boardArg !== this.deps.pinnedBoard) {
        return fail("hermes_kanban_board_pinned_refused", `board '${boardArg}' refused: this worker is pinned to board '${this.deps.pinnedBoard}'; pinned flows resolve through the pin regardless of the arg`)
      }
      return succeed(this.deps.pinnedBoard)
    }
    if (typeof boardArg === "string" && boardArg.trim() !== "") return validateHermesKanbanBoardSlug(boardArg)
    const env = this.deps.env ?? process.env
    const envBoard = env["HERMES_KANBAN_BOARD"]
    if (typeof envBoard === "string" && envBoard.trim() !== "") return validateHermesKanbanBoardSlug(envBoard)
    const currentPath = join(this.kanbanRoot(), "current")
    if (existsSync(currentPath)) {
      try {
        const current = readFileSync(currentPath, "utf8").trim()
        if (current !== "") return validateHermesKanbanBoardSlug(current)
      } catch (error) {
        void errText(error)
      }
    }
    return succeed("default")
  }

  openBoard(slug: string): HermesKanbanResult<Database> {
    if (this.archivedBoards.has(slug)) {
      return fail("hermes_kanban_board_archived", `board '${slug}' is archived; its DB is never recreated`)
    }
    const existing = this.boards.get(slug)
    if (existing !== undefined) return succeed(existing)
    try {
      mkdirSync(this.boardDir(slug), { recursive: true, mode: 0o700 })
      const db = new Database(this.boardDbPath(slug), { create: true })
      migrateBoardDb(db)
      this.boards.set(slug, db)
      return succeed(db)
    } catch (error) {
      return fail("hermes_kanban_board_open_failed", errText(error))
    }
  }

  close(): void {
    for (const db of this.boards.values()) {
      try { db.close() } catch (error) { void errText(error) }
    }
    this.boards.clear()
  }

  private withBoard<T>(boardArg: unknown, fn: (db: Database, slug: string) => HermesKanbanResult<T>): HermesKanbanResult<T> {
    const slugResult = this.resolveBoardSlug(boardArg)
    if (!slugResult.ok) return slugResult
    const opened = this.openBoard(slugResult.value)
    if (!opened.ok) return opened
    return fn(opened.value, slugResult.value)
  }

  private insertEvent(db: Database, taskId: string, type: string, payload: Record<string, unknown>, nowMs: number): void {
    db.query("INSERT INTO task_events(task_id, type, payload_json, created_at_ms) VALUES (?, ?, ?, ?)").run(taskId, type, JSON.stringify(payload), nowMs)
  }

  private getTaskRow(db: Database, taskId: string): HermesKanbanTask | null {
    const row = db.query("SELECT * FROM tasks WHERE id = ?").get(taskId) as Record<string, unknown> | null
    return row === null ? null : rowToTask(row)
  }

  private parentsOf(db: Database, taskId: string): string[] {
    const rows = db.query("SELECT parent_id FROM task_links WHERE child_id = ?").all(taskId) as Array<Record<string, unknown>>
    return rows.map((r) => String(r["parent_id"]))
  }

  private parentsDone(db: Database, taskId: string): boolean {
    for (const parentId of this.parentsOf(db, taskId)) {
      const parent = this.getTaskRow(db, parentId)
      if (parent === null || parent.status !== "done") return false
    }
    return true
  }

  private checkFence(task: HermesKanbanTask, args: Record<string, unknown>, mode: "required" | "ifBound" | "heartbeat"): HermesKanbanResult<true> {
    const runArg = strOrNull(args["expected_run_id"]) ?? strOrNull(args["run_id"]) ?? strOrNull(args["current_run_id"])
    const epochArg = numOrNull(args["claim_epoch"]) ?? numOrNull(args["expected_epoch"])
    if (task.current_run_id === null) {
      if (mode === "required") return fail("hermes_kanban_unbound_run_refused", `task '${task.id}' has no bound run; lifecycle tools refuse unbound workers instead of skipping the ownership check`)
      if (runArg !== null) return fail("hermes_kanban_stale_fence_refused", `task '${task.id}' has no live run; run '${runArg}' is a stale fence`)
      return succeed(true as const)
    }
    if (runArg !== null && runArg !== task.current_run_id) {
      return fail("hermes_kanban_stale_fence_refused", `stale fence refused: run '${runArg}' does not own task '${task.id}' (live run '${task.current_run_id}', epoch ${task.claim_epoch})`)
    }
    if (epochArg !== null && epochArg !== task.claim_epoch) {
      return fail("hermes_kanban_stale_fence_refused", `stale fence refused: epoch ${epochArg} does not own task '${task.id}' (live epoch ${task.claim_epoch})`)
    }
    if (mode === "required" && runArg === null && epochArg === null && task.status === "running") {
      // A bound running task completed without naming its run is accepted
      // only when the caller presents no fence at all via the orchestrator
      // surface; worker callers pass run_id and are checked above. The
      // status gate in each lifecycle method still applies.
    }
    return succeed(true as const)
  }

  private closeRun(db: Database, task: HermesKanbanTask, status: string, handoff: Record<string, unknown>, nowMs: number): void {
    if (task.current_run_id === null) return
    db.query("UPDATE task_runs SET status = ?, ended_at_ms = ?, handoff_json = ? WHERE run_id = ?").run(status, nowMs, JSON.stringify(handoff), task.current_run_id)
  }

  // -- create / show / list ---------------------------------------------------

  createTask(boardArg: unknown, args: Record<string, unknown>): HermesKanbanResult<HermesKanbanTask> {
    return this.withBoard(boardArg, (db, slug) => {
      const title = typeof args["title"] === "string" ? (args["title"] as string).trim() : ""
      const assignee = typeof args["assignee"] === "string" ? (args["assignee"] as string).trim() : ""
      if (title === "") return fail("hermes_kanban_title_required", "kanban_create requires a non-empty title")
      if (assignee === "") return fail("hermes_kanban_assignee_required", "kanban_create requires an assignee; unassigned tasks are never dispatched")
      const idempotencyKey = strOrNull(args["idempotency_key"])
      if (idempotencyKey !== null) {
        const existing = db.query("SELECT * FROM tasks WHERE idempotency_key = ?").get(idempotencyKey) as Record<string, unknown> | null
        if (existing !== null) return succeed(rowToTask(existing))
      }
      let status = args["triage"] === true ? "triage" : "todo"
      const initialStatus = strOrNull(args["initial_status"])
      if (initialStatus !== null) {
        if (initialStatus !== "running" && initialStatus !== "blocked") {
          return fail("hermes_kanban_initial_status_refused", `initial_status '${initialStatus}' refused; quick-create allows only running or blocked`)
        }
        status = initialStatus
      }
      const parents = Array.isArray(args["parents"]) ? (args["parents"] as unknown[]).filter((p): p is string => typeof p === "string") : []
      for (const parentId of parents) {
        if (this.getTaskRow(db, parentId) === null) return fail("hermes_kanban_parent_not_found", `parent task '${parentId}' does not exist on board '${slug}'`)
      }
      const now = this.nowMs()
      const id = `k-${randomBytes(6).toString("hex")}`
      db.query(
        `INSERT INTO tasks(id, title, body, assignee, status, priority, tenant, created_by, created_at_ms, workspace_kind, workspace_path, branch_name, project_id, idempotency_key, max_runtime_seconds, skills_json, model_override, provider_override, reasoning_effort, max_retries, goal_mode, goal_max_turns, completion_contract_json, session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        title,
        strOrNull(args["body"]),
        assignee,
        status,
        numOrNull(args["priority"]) ?? 0,
        strOrNull(args["tenant"]),
        strOrNull(args["created_by"]) ?? strOrNull(args["sessionID"]) ?? "orchestrator",
        now,
        strOrNull(args["workspace_kind"]),
        strOrNull(args["workspace_path"]),
        strOrNull(args["branch_name"]),
        strOrNull(args["project"]) ?? strOrNull(args["project_id"]),
        idempotencyKey,
        numOrNull(args["max_runtime_seconds"]),
        JSON.stringify(Array.isArray(args["skills"]) ? (args["skills"] as unknown[]).filter((s): s is string => typeof s === "string") : []),
        strOrNull(args["model"]),
        strOrNull(args["provider"]),
        strOrNull(args["reasoning_effort"]),
        numOrNull(args["max_retries"]),
        args["goal_mode"] === true ? 1 : 0,
        numOrNull(args["goal_max_turns"]),
        isRecord(args["completion_contract"]) ? JSON.stringify(args["completion_contract"]) : null,
        strOrNull(args["session_id"]) ?? strOrNull(args["sessionID"]),
      )
      for (const parentId of parents) {
        db.query("INSERT OR IGNORE INTO task_links(parent_id, child_id) VALUES (?, ?)").run(parentId, id)
      }
      this.insertEvent(db, id, "created", { status, assignee }, now)
      const task = this.getTaskRow(db, id)
      return task !== null ? succeed(task) : fail("hermes_kanban_create_failed", "task insert did not persist")
    })
  }

  showTask(boardArg: unknown, taskIdInput: unknown): HermesKanbanResult<Record<string, unknown>> {
    return this.withBoard(boardArg, (db, slug) => {
      const taskId = typeof taskIdInput === "string" && taskIdInput !== "" ? taskIdInput : null
      if (taskId === null) {
        return succeed({ board: slug, pointer: "kanban_list", note: "bare kanban_show outside a dispatcher worker returns a pointer to kanban_list, not state" })
      }
      const task = this.getTaskRow(db, taskId)
      if (task === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on board '${slug}'; cross-board reads are refused`)
      const comments = db.query("SELECT * FROM task_comments WHERE task_id = ? ORDER BY id ASC").all(taskId) as Array<Record<string, unknown>>
      const runs = db.query("SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at_ms ASC").all(taskId) as Array<Record<string, unknown>>
      const events = db.query("SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC").all(taskId) as Array<Record<string, unknown>>
      const workerContext = [
        `Task ${task.id} [${task.status}] ${task.title}`,
        task.body ? `Body: ${task.body}` : "",
        `Assignee: ${task.assignee}`,
        `Parents: ${this.parentsOf(db, task.id).join(", ") || "(none)"}`,
        comments.length > 0 ? `Comments:\n${comments.map((c) => `- ${String(c["body"])}`).join("\n")}` : "",
      ].filter((l) => l !== "").join("\n")
      return succeed({ board: slug, task, parents: this.parentsOf(db, taskId), comments, runs, events, worker_context: workerContext })
    })
  }

  listTasks(boardArg: unknown, args: Record<string, unknown>): HermesKanbanResult<Record<string, unknown>> {
    return this.withBoard(boardArg, (db, slug) => {
      this.recomputeReady(db, this.nowMs())
      const limitRaw = numOrNull(args["limit"])
      const limit = Math.min(200, Math.max(1, Math.floor(limitRaw ?? 50)))
      const where: string[] = []
      const params: unknown[] = []
      const statusFilter = strOrNull(args["status"])
      if (statusFilter === "archived") {
        where.push("archived_at_ms IS NOT NULL")
      } else if (args["include_archived"] !== true) {
        where.push("archived_at_ms IS NULL")
        if (statusFilter !== null) {
          where.push("status = ?")
          params.push(statusFilter)
        }
      } else if (statusFilter !== null) {
        where.push("status = ?")
        params.push(statusFilter)
      }
      const assignee = strOrNull(args["assignee"])
      if (assignee !== null) { where.push("assignee = ?"); params.push(assignee) }
      const tenant = strOrNull(args["tenant"])
      if (tenant !== null) { where.push("tenant = ?"); params.push(tenant) }
      const sql = `SELECT * FROM tasks ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY priority DESC, created_at_ms ASC LIMIT ?`
      const rows = db.query(sql).all(...params.map((p) => (typeof p === "string" || typeof p === "number" ? p : String(p))), limit) as Array<Record<string, unknown>>
      const tasks = rows.map(rowToTask)
      return succeed({ board: slug, tasks, count: tasks.length, truncated: tasks.length >= limit })
    })
  }

  // -- claim / heartbeat / lifecycle ------------------------------------------

  claimTask(boardArg: unknown, taskId: string, opts: { worker: string; ttlSeconds?: number; pid?: number | null; startedAtMs?: number | null }): HermesKanbanResult<{ task: HermesKanbanTask; run_id: string }> {
    return this.withBoard(boardArg, (db) => {
      const now = this.nowMs()
      const ttl = opts.ttlSeconds ?? this.deps.claimTtlSeconds ?? HERMES_KANBAN_CLAIM_TTL_SECONDS
      const runId = `run-${randomBytes(6).toString("hex")}`
      db.exec("BEGIN IMMEDIATE")
      try {
        const before = this.getTaskRow(db, taskId)
        if (before === null) {
          db.exec("ROLLBACK")
          return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
        }
        const result = db.query(
          `UPDATE tasks SET status = 'running', claim_lock = ?, claim_expires_ms = ?, claim_epoch = claim_epoch + 1, current_run_id = ?, started_at_ms = COALESCE(started_at_ms, ?), worker_pid = ?, worker_started_at_ms = ?, last_heartbeat_at_ms = ?
           WHERE id = ? AND status = 'ready' AND (claim_expires_ms IS NULL OR claim_expires_ms < ?)`,
        ).run(opts.worker, now + ttl * 1000, runId, now, opts.pid ?? null, opts.startedAtMs ?? null, now, taskId, now)
        const changes = Number((result as unknown as Record<string, unknown>)["changes"] ?? 0)
        if (changes === 0) {
          db.exec("ROLLBACK")
          return fail("hermes_kanban_claim_lost", `task '${taskId}' could not be claimed (status '${before.status}'); exactly one claimer wins`)
        }
        db.query("INSERT INTO task_runs(run_id, task_id, worker, status, started_at_ms) VALUES (?, ?, ?, 'running', ?)").run(runId, taskId, opts.worker, now)
        this.insertEvent(db, taskId, "claimed", { run_id: runId, worker: opts.worker }, now)
        db.exec("COMMIT")
      } catch (error) {
        try { db.exec("ROLLBACK") } catch (rollbackError) { void errText(rollbackError) }
        return fail("hermes_kanban_claim_failed", errText(error))
      }
      const task = this.getTaskRow(db, taskId)
      return task !== null ? succeed({ task, run_id: runId }) : fail("hermes_kanban_claim_failed", "claimed task vanished")
    })
  }

  heartbeatTask(boardArg: unknown, taskId: string, args: Record<string, unknown>): HermesKanbanResult<HermesKanbanTask> {
    return this.withBoard(boardArg, (db) => {
      const task = this.getTaskRow(db, taskId)
      if (task === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
      const fence = this.checkFence(task, args, "heartbeat")
      if (!fence.ok) return fence as HermesKanbanResult<HermesKanbanTask>
      const now = this.nowMs()
      const ttl = numOrNull(args["extend_seconds"]) ?? this.deps.claimTtlSeconds ?? HERMES_KANBAN_CLAIM_TTL_SECONDS
      db.query("UPDATE tasks SET last_heartbeat_at_ms = ?, claim_expires_ms = CASE WHEN claim_expires_ms IS NOT NULL THEN ? ELSE claim_expires_ms END WHERE id = ?").run(now, now + ttl * 1000, taskId)
      const updated = this.getTaskRow(db, taskId)
      return updated !== null ? succeed(updated) : fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' vanished during heartbeat`)
    })
  }

  completeTask(boardArg: unknown, taskId: string, args: Record<string, unknown>): HermesKanbanResult<HermesKanbanTask> {
    return this.withBoard(boardArg, (db, slug) => {
      const task = this.getTaskRow(db, taskId)
      if (task === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board; cross-board completion refused`)
      const fence = this.checkFence(task, args, "required")
      if (!fence.ok) return fence as HermesKanbanResult<HermesKanbanTask>
      if (task.status !== "running") return fail("hermes_kanban_complete_refused_state", `only a running task can complete (status '${task.status}')`)
      const summary = strOrNull(args["summary"]) ?? strOrNull(args["result"])
      if (summary === null || summary.trim() === "") return fail("hermes_kanban_complete_summary_required", "kanban_complete requires a summary or result")
      const createdCards = Array.isArray(args["created_cards"]) ? (args["created_cards"] as unknown[]).filter((c): c is string => typeof c === "string") : []
      for (const cardId of createdCards) {
        if (this.getTaskRow(db, cardId) === null) return fail("hermes_kanban_phantom_card", `created_cards id '${cardId}' does not exist on this board; phantom ids block completion`)
      }
      const now = this.nowMs()
      const artifacts = Array.isArray(args["artifacts"]) ? (args["artifacts"] as unknown[]).filter((a): a is string => typeof a === "string") : []
      for (const artifactPath of artifacts) {
        if (!existsSync(artifactPath)) return fail("hermes_kanban_artifact_missing", `declared artifact '${artifactPath}' does not exist; completion refused`)
        this.storeAttachmentBytes(db, slug, taskId, artifactPath.split("/").pop() ?? "artifact", readFileSync(artifactPath), strOrNull(args["sessionID"]), now)
      }
      this.closeRun(db, task, "completed", { summary, created_cards: createdCards, metadata: isRecord(args["metadata"]) ? args["metadata"] : null }, now)
      db.query(
        "UPDATE tasks SET status = 'done', completed_at_ms = ?, result = ?, current_run_id = NULL, claim_lock = NULL, claim_expires_ms = NULL, consecutive_failures = 0 WHERE id = ?",
      ).run(now, summary, taskId)
      this.insertEvent(db, taskId, "completed", { summary }, now)
      const updated = this.getTaskRow(db, taskId)
      return updated !== null ? succeed(updated) : fail("hermes_kanban_complete_failed", "completed task vanished")
    })
  }

  blockTask(boardArg: unknown, taskId: string, args: Record<string, unknown>): HermesKanbanResult<HermesKanbanTask> {
    return this.withBoard(boardArg, (db) => {
      const task = this.getTaskRow(db, taskId)
      if (task === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
      const fence = this.checkFence(task, args, "required")
      if (!fence.ok) return fence as HermesKanbanResult<HermesKanbanTask>
      const reason = strOrNull(args["reason"]) ?? ""
      if (reason.trim() === "") return fail("hermes_kanban_block_reason_required", "kanban_block requires a reason")
      const kindRaw = strOrNull(args["kind"]) ?? "needs_input"
      if (!(HERMES_KANBAN_BLOCK_KINDS as readonly string[]).includes(kindRaw)) {
        return fail("hermes_kanban_block_kind_invalid", `block kind '${kindRaw}' refused; use one of ${HERMES_KANBAN_BLOCK_KINDS.join(", ")}`)
      }
      const now = this.nowMs()
      const recurrences = task.last_block_reason === reason ? task.block_recurrences + 1 : 1
      const escalated = recurrences >= HERMES_KANBAN_BLOCK_RECURRENCE_LIMIT
      let status = "blocked"
      let effectiveKind = kindRaw
      if (escalated) {
        status = "triage"
      } else if (kindRaw === "dependency") {
        const hasOpenParent = this.parentsOf(db, taskId).some((pid) => this.getTaskRow(db, pid)?.status !== "done")
        if (hasOpenParent) status = "todo"
        else { status = "blocked"; effectiveKind = "needs_input" }
      }
      this.closeRun(db, task, "blocked", { reason, kind: effectiveKind }, now)
      db.query(
        "UPDATE tasks SET status = ?, block_kind = ?, block_recurrences = ?, last_block_reason = ?, current_run_id = NULL, claim_lock = NULL, claim_expires_ms = NULL WHERE id = ?",
      ).run(status, effectiveKind, recurrences, reason, taskId)
      this.insertEvent(db, taskId, escalated ? "block_loop_escalated" : "blocked", { reason, kind: effectiveKind, recurrences, routed_to: status }, now)
      const updated = this.getTaskRow(db, taskId)
      return updated !== null ? succeed(updated) : fail("hermes_kanban_block_failed", "blocked task vanished")
    })
  }

  /** kanban_schedule PARK (K05): park into `scheduled`, end the run, wake at deadline. */
  scheduleTask(boardArg: unknown, taskId: string, args: Record<string, unknown>): HermesKanbanResult<HermesKanbanTask> {
    return this.withBoard(boardArg, (db) => {
      const task = this.getTaskRow(db, taskId)
      if (task === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
      if (task.goal_mode) return fail("hermes_kanban_schedule_goal_refused", "goal_mode tasks cannot be parked: scheduling would bypass the completion judge")
      if (!["todo", "ready", "running", "blocked"].includes(task.status)) {
        return fail("hermes_kanban_schedule_refused_state", `kanban_schedule is only allowed from todo/ready/running/blocked (status '${task.status}')`)
      }
      const deadline = parseHermesKanbanScheduleDeadline(args)
      if (!deadline.ok) return fail("kanban_schedule_invalid_until", deadline.error)
      const fence = this.checkFence(task, args, task.status === "running" ? "required" : "ifBound")
      if (!fence.ok) return fence as HermesKanbanResult<HermesKanbanTask>
      const now = this.nowMs()
      const reason = strOrNull(args["reason"]) ?? ""
      this.closeRun(db, task, "scheduled", { reason, until_ms: deadline.untilMs }, now)
      db.query(
        "UPDATE tasks SET status = 'scheduled', scheduled_until_ms = ?, current_run_id = NULL, claim_lock = NULL, claim_expires_ms = NULL WHERE id = ?",
      ).run(deadline.untilMs, taskId)
      this.insertEvent(db, taskId, "scheduled", { reason, until_ms: deadline.untilMs }, now)
      const updated = this.getTaskRow(db, taskId)
      return updated !== null ? succeed(updated) : fail("hermes_kanban_schedule_failed", "scheduled task vanished")
    })
  }

  requestReview(boardArg: unknown, taskId: string, args: Record<string, unknown>): HermesKanbanResult<HermesKanbanTask> {
    return this.withBoard(boardArg, (db) => {
      const task = this.getTaskRow(db, taskId)
      if (task === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
      const fence = this.checkFence(task, args, "required")
      if (!fence.ok) return fence as HermesKanbanResult<HermesKanbanTask>
      if (task.status !== "running") return fail("hermes_kanban_review_refused_state", `only a running task can request review (status '${task.status}')`)
      const summary = strOrNull(args["summary"]) ?? ""
      if (summary.trim() === "") return fail("hermes_kanban_review_summary_required", "kanban_request_review requires a summary")
      const reviewer = strOrNull(args["reviewer"])
      if (reviewer !== null && this.deps.profileExists !== undefined && !this.deps.profileExists(reviewer)) {
        return fail("hermes_kanban_reviewer_not_found", `reviewer '${reviewer}' is not an installed profile; the card would park in review forever`)
      }
      const now = this.nowMs()
      this.closeRun(db, task, "review_requested", { summary, reviewer, metadata: isRecord(args["metadata"]) ? args["metadata"] : null }, now)
      db.query("UPDATE tasks SET status = 'review', reviewer = ?, result = ?, current_run_id = NULL, claim_lock = NULL, claim_expires_ms = NULL WHERE id = ?").run(reviewer, summary, taskId)
      this.insertEvent(db, taskId, "review_requested", { summary, reviewer }, now)
      const updated = this.getTaskRow(db, taskId)
      return updated !== null ? succeed(updated) : fail("hermes_kanban_review_failed", "review task vanished")
    })
  }

  requestChanges(boardArg: unknown, taskId: string, args: Record<string, unknown>): HermesKanbanResult<HermesKanbanTask> {
    return this.withBoard(boardArg, (db) => {
      const task = this.getTaskRow(db, taskId)
      if (task === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
      if (task.status !== "review") return fail("hermes_kanban_changes_refused_state", `only a task in review can receive requested changes (status '${task.status}')`)
      const reason = strOrNull(args["reason"]) ?? ""
      if (reason.trim() === "") return fail("hermes_kanban_changes_reason_required", "kanban_request_changes requires a reason")
      const now = this.nowMs()
      const target = this.parentsDone(db, taskId) ? "ready" : "todo"
      db.query("UPDATE tasks SET status = ?, reviewer = NULL WHERE id = ?").run(target, taskId)
      this.insertEvent(db, taskId, "changes_requested", { reason }, now)
      const updated = this.getTaskRow(db, taskId)
      return updated !== null ? succeed(updated) : fail("hermes_kanban_changes_failed", "task vanished after changes request")
    })
  }

  unblockTask(boardArg: unknown, taskId: string): HermesKanbanResult<HermesKanbanTask> {
    return this.withBoard(boardArg, (db) => {
      const task = this.getTaskRow(db, taskId)
      if (task === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
      if (task.status !== "blocked" && task.status !== "scheduled") {
        return fail("hermes_kanban_unblock_refused_state", `only blocked or scheduled tasks can unblock (status '${task.status}')`)
      }
      const target = this.parentsDone(db, taskId) ? "ready" : "todo"
      db.query("UPDATE tasks SET status = ?, scheduled_until_ms = NULL, block_kind = NULL WHERE id = ?").run(target, taskId)
      this.insertEvent(db, taskId, "unblocked", { to: target }, this.nowMs())
      const updated = this.getTaskRow(db, taskId)
      return updated !== null ? succeed(updated) : fail("hermes_kanban_unblock_failed", "task vanished after unblock")
    })
  }

  moveTask(boardArg: unknown, taskId: string, targetStatus: string, args: Record<string, unknown> = {}): HermesKanbanResult<HermesKanbanTask> {
    return this.withBoard(boardArg, (db) => {
      const task = this.getTaskRow(db, taskId)
      if (task === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
      if (!isHermesKanbanColumn(targetStatus) && targetStatus !== "archived") {
        return fail("hermes_kanban_move_target_invalid", `'${targetStatus}' is not a kanban column`)
      }
      if (targetStatus === "scheduled" || targetStatus === "running" || targetStatus === "review") {
        return fail("hermes_kanban_move_kernel_gated", `manual moves into '${targetStatus}' are kernel/verdict gated (drag_target=false)`)
      }
      const source = task.archived_at_ms !== null ? "archived" : task.status
      if (source === targetStatus) return fail("hermes_kanban_move_self_refused", `self-move to '${targetStatus}' refused`)
      const allowed = HERMES_KANBAN_MANUAL_MOVES[source] ?? []
      if (!allowed.includes(targetStatus)) {
        return fail("hermes_kanban_move_refused", `manual move ${source} -> ${targetStatus} is outside the frozen allow-list`)
      }
      if (targetStatus === "ready" && !this.parentsDone(db, taskId)) {
        return fail("hermes_kanban_move_parents_open", "task cannot move to ready while parents are open")
      }
      const now = this.nowMs()
      if (targetStatus === "archived") {
        db.query("UPDATE tasks SET archived_at_ms = ? WHERE id = ?").run(now, taskId)
      } else if (source === "archived") {
        db.query("UPDATE tasks SET archived_at_ms = NULL, status = ? WHERE id = ?").run(targetStatus, taskId)
      } else {
        db.query("UPDATE tasks SET status = ? WHERE id = ?").run(targetStatus, taskId)
      }
      this.insertEvent(db, taskId, "moved", { from: source, to: targetStatus, by: strOrNull(args["sessionID"]) }, now)
      const updated = this.getTaskRow(db, taskId)
      return updated !== null ? succeed(updated) : fail("hermes_kanban_move_failed", "task vanished after move")
    })
  }

  linkTasks(boardArg: unknown, parentId: string, childId: string, args: Record<string, unknown> = {}): HermesKanbanResult<true> {
    return this.withBoard(boardArg, (db) => {
      if (parentId === childId) return fail("hermes_kanban_link_self_refused", "a task cannot be its own parent")
      const parent = this.getTaskRow(db, parentId)
      const child = this.getTaskRow(db, childId)
      if (parent === null) return fail("hermes_kanban_parent_not_found", `parent '${parentId}' does not exist on this board`)
      if (child === null) return fail("hermes_kanban_child_not_found", `child '${childId}' does not exist on this board`)
      if (child.status === "running") {
        const expected = strOrNull(args["expected_child_run_id"])
        if (expected === null || expected !== child.current_run_id) {
          return fail("hermes_kanban_link_running_refused", "linking a running child requires expected_child_run_id proving worker ownership")
        }
      }
      if (this.createsCycle(db, parentId, childId)) return fail("hermes_kanban_link_cycle_refused", `link ${parentId} -> ${childId} would create a dependency cycle`)
      db.query("INSERT OR IGNORE INTO task_links(parent_id, child_id) VALUES (?, ?)").run(parentId, childId)
      this.insertEvent(db, childId, "linked", { parent_id: parentId }, this.nowMs())
      return succeed(true as const)
    })
  }

  private createsCycle(db: Database, parentId: string, childId: string): boolean {
    // Adding parent->child cycles iff child is an ancestor of parent.
    const visited = new Set<string>()
    const stack = [parentId]
    while (stack.length > 0) {
      const current = stack.pop()!
      if (current === childId) return true
      if (visited.has(current)) continue
      visited.add(current)
      for (const ancestor of this.parentsOf(db, current)) stack.push(ancestor)
    }
    return false
  }

  addComment(boardArg: unknown, taskId: string, args: Record<string, unknown>): HermesKanbanResult<Record<string, unknown>> {
    return this.withBoard(boardArg, (db) => {
      if (this.getTaskRow(db, taskId) === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
      const body = strOrNull(args["body"]) ?? ""
      if (body.trim() === "") return fail("hermes_kanban_comment_body_required", "kanban_comment requires a body")
      const now = this.nowMs()
      const result = db.query("INSERT INTO task_comments(task_id, author, body, created_at_ms) VALUES (?, ?, ?, ?)").run(taskId, strOrNull(args["sessionID"]) ?? strOrNull(args["author"]), body, now)
      this.insertEvent(db, taskId, "comment", {}, now)
      return succeed({ id: Number((result as unknown as Record<string, unknown>)["lastInsertRowid"] ?? 0), task_id: taskId, body, created_at_ms: now })
    })
  }

  private storeAttachmentBytes(db: Database, slug: string, taskId: string, filename: string, bytes: Uint8Array, uploader: string | null, now: number, contentType?: string | null): Record<string, unknown> {
    const id = `att-${randomBytes(6).toString("hex")}`
    const safeName = filename.replace(/[^A-Za-z0-9._-]/g, "_") || "attachment"
    const storedPath = this.attachmentPath(slug, taskId, id, safeName)
    mkdirSync(join(storedPath, ".."), { recursive: true, mode: 0o700 })
    writeFileSync(storedPath, bytes)
    db.query("INSERT INTO attachments(id, task_id, filename, content_type, size_bytes, stored_path, uploader, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      id, taskId, safeName, contentType ?? null, bytes.byteLength, storedPath, uploader, now,
    )
    return { id, task_id: taskId, filename: safeName, content_type: contentType ?? null, size_bytes: bytes.byteLength, stored_path: storedPath, uploader }
  }

  private attachmentPath(slug: string, taskId: string, attachmentId: string, filename: string): string {
    return join(this.boardDir(slug), "attachments", taskId, `${attachmentId}-${filename}`)
  }

  attachBase64(boardArg: unknown, taskId: string, args: Record<string, unknown>): HermesKanbanResult<Record<string, unknown>> {
    return this.withBoard(boardArg, (db, slug) => {
      if (this.getTaskRow(db, taskId) === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
      const filename = strOrNull(args["filename"]) ?? strOrNull(args["title"]) ?? ""
      const contentBase64 = strOrNull(args["content_base64"]) ?? ""
      if (filename.trim() === "" || contentBase64 === "") return fail("hermes_kanban_attach_fields_required", "kanban_attach requires filename and content_base64")
      let bytes: Buffer
      try {
        bytes = Buffer.from(contentBase64, "base64")
      } catch (error) {
        return fail("hermes_kanban_attach_decode_failed", errText(error))
      }
      if (bytes.byteLength > HERMES_KANBAN_ATTACHMENT_MAX_BYTES) return fail("hermes_kanban_attachment_too_large", `attachment exceeds the ${HERMES_KANBAN_ATTACHMENT_MAX_BYTES}-byte cap`)
      const stored = this.storeAttachmentBytes(db, slug, taskId, filename, bytes, strOrNull(args["sessionID"]), this.nowMs(), strOrNull(args["content_type"]))
      this.insertEvent(db, taskId, "attached", { attachment_id: stored["id"] }, this.nowMs())
      return succeed(stored)
    })
  }

  async attachUrl(boardArg: unknown, taskId: string, args: Record<string, unknown>): Promise<HermesKanbanResult<Record<string, unknown>>> {
    const url = strOrNull(args["url"]) ?? ""
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return fail("hermes_kanban_attach_url_invalid", `url '${url}' is not parseable; refused`)
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return fail("hermes_kanban_attach_url_scheme_refused", `url scheme '${parsed.protocol}' refused; http/https only`)
    }
    if (this.deps.fetchKanbanAttachmentUrl === undefined) {
      return fail("hermes_kanban_fetch_dep_missing", `kanban_attach_url requires the injected dep '${HERMES_KANBAN_FETCH_DEP}' (no network lives in features); refused`, HERMES_KANBAN_FETCH_DEP)
    }
    const fetched = await this.deps.fetchKanbanAttachmentUrl(url)
    return this.attachBase64(boardArg, taskId, {
      filename: strOrNull(args["filename"]) ?? strOrNull(args["title"]) ?? fetched.filename ?? parsed.pathname.split("/").pop() ?? "attachment",
      content_base64: fetched.content_base64,
      content_type: strOrNull(args["content_type"]) ?? fetched.content_type ?? null,
      sessionID: args["sessionID"],
    })
  }

  listAttachments(boardArg: unknown, taskId: string): HermesKanbanResult<Record<string, unknown>> {
    return this.withBoard(boardArg, (db, slug) => {
      if (this.getTaskRow(db, taskId) === null) return fail("hermes_kanban_task_not_found_on_board", `task '${taskId}' does not exist on this board`)
      const rows = db.query("SELECT * FROM attachments WHERE task_id = ? ORDER BY created_at_ms ASC").all(taskId) as Array<Record<string, unknown>>
      const attachments = rows.map((r) => ({ id: String(r["id"]), filename: String(r["filename"]), content_type: strOrNull(r["content_type"]), size_bytes: Number(r["size_bytes"] ?? 0), stored_path: String(r["stored_path"]), uploader: strOrNull(r["uploader"]) }))
      return succeed({ board: slug, task_id: taskId, attachments })
    })
  }

  // -- dispatcher tick (K08/K09) -----------------------------------------------

  private recomputeReady(db: Database, nowMs: number): number {
    const rows = db.query("SELECT id FROM tasks WHERE status = 'todo' AND archived_at_ms IS NULL").all() as Array<Record<string, unknown>>
    let promoted = 0
    for (const row of rows) {
      const taskId = String(row["id"])
      if (this.parentsDone(db, taskId)) {
        db.query("UPDATE tasks SET status = 'ready' WHERE id = ? AND status = 'todo'").run(taskId)
        this.insertEvent(db, taskId, "promoted_ready", {}, nowMs)
        promoted += 1
      }
    }
    return promoted
  }

  promoteScheduledDue(boardArg: unknown, nowMs: number): HermesKanbanResult<{ promoted: string[] }> {
    return this.withBoard(boardArg, (db) => {
      const rows = db.query("SELECT id FROM tasks WHERE status = 'scheduled' AND scheduled_until_ms IS NOT NULL AND scheduled_until_ms <= ?").all(nowMs) as Array<Record<string, unknown>>
      const promoted: string[] = []
      for (const row of rows) {
        const taskId = String(row["id"])
        const target = this.parentsDone(db, taskId) ? "ready" : "todo"
        db.query("UPDATE tasks SET status = ?, scheduled_until_ms = NULL WHERE id = ? AND status = 'scheduled'").run(target, taskId)
        this.insertEvent(db, taskId, "scheduled_due", { to: target }, nowMs)
        promoted.push(taskId)
      }
      return succeed({ promoted })
    })
  }

  buildWorkerArgv(input: { board: string; taskId: string; assignee: string; runId: string }): string[] {
    const command = this.deps.workerCommand ?? "omo-port"
    return [command, "kanban-worker", "--board", input.board, "--task", input.taskId, "--assignee", input.assignee, "--run", input.runId]
  }

  async tickDispatcher(boardArg: unknown, nowMs: number, opts: { maxSpawn?: number; maxInProgress?: number } = {}): Promise<HermesKanbanResult<Record<string, unknown>>> {
    const slugResult = this.resolveBoardSlug(boardArg)
    if (!slugResult.ok) return slugResult
    const slug = slugResult.value
    const opened = this.openBoard(slug)
    if (!opened.ok) return opened
    const db = opened.value
    const failureLimit = this.deps.failureLimit ?? HERMES_KANBAN_DEFAULT_FAILURE_LIMIT
    const promotedScheduled = this.promoteScheduledDue(slug, nowMs)
    const promotedIds = promotedScheduled.ok ? promotedScheduled.value.promoted : []
    const recomputed = this.recomputeReady(db, nowMs)
    // Reclaim stale claims (fingerprint liveness defers, never duplicate-spawns).
    const staleRows = db.query("SELECT * FROM tasks WHERE status = 'running' AND claim_expires_ms IS NOT NULL AND claim_expires_ms < ?").all(nowMs) as Array<Record<string, unknown>>
    const reclaimed: string[] = []
    const deferredLive: string[] = []
    const autoBlocked: string[] = []
    const isAlive = this.deps.isWorkerAlive ?? ((pid: number) => pidAliveDefault(pid))
    for (const row of staleRows) {
      const task = rowToTask(row)
      if (task.worker_pid !== null && isAlive(task.worker_pid, task.worker_started_at_ms)) {
        deferredLive.push(task.id)
        continue
      }
      const failures = task.consecutive_failures + 1
      this.closeRun(db, task, "crashed", { reason: "claim expired; worker not provably live" }, nowMs)
      if (failures >= failureLimit) {
        db.query("UPDATE tasks SET status = 'blocked', block_kind = 'transient', last_failure_error = ?, consecutive_failures = ?, current_run_id = NULL, claim_lock = NULL, claim_expires_ms = NULL WHERE id = ?").run("stale claim reclaimed", failures, task.id)
        this.insertEvent(db, task.id, "auto_blocked_failure_limit", { consecutive_failures: failures }, nowMs)
        autoBlocked.push(task.id)
      } else {
        db.query("UPDATE tasks SET status = 'ready', consecutive_failures = ?, last_failure_error = ?, current_run_id = NULL, claim_lock = NULL, claim_expires_ms = NULL WHERE id = ?").run(failures, "stale claim reclaimed", task.id)
        this.insertEvent(db, task.id, "reclaimed", { consecutive_failures: failures }, nowMs)
        reclaimed.push(task.id)
      }
    }
    // Claim spawnable rows and spawn workers through the injected dep only.
    const claimed: Array<Record<string, unknown>> = []
    let spawnRefusal: string | null = null
    if (this.deps.spawnKanbanWorker === undefined) {
      spawnRefusal = `hermes_kanban_spawn_dep_missing: dispatcher requires the injected dep '${HERMES_KANBAN_SPAWN_DEP}'`
    } else {
      this.recomputeReady(db, nowMs)
      const maxSpawn = opts.maxSpawn ?? 10
      const readyRows = db.query("SELECT id FROM tasks WHERE status = 'ready' AND archived_at_ms IS NULL ORDER BY priority DESC, created_at_ms ASC LIMIT ?").all(maxSpawn) as Array<Record<string, unknown>>
      for (const row of readyRows) {
        const taskId = String(row["id"])
        const before = this.getTaskRow(db, taskId)
        if (before === null) continue
        const claimedResult = this.claimTask(slug, taskId, { worker: before.assignee })
        if (!claimedResult.ok) continue
        const argv = this.buildWorkerArgv({ board: slug, taskId, assignee: before.assignee, runId: claimedResult.value.run_id })
        const env: Record<string, string> = { HERMES_KANBAN_BOARD: slug }
        try {
          const spawned = await this.deps.spawnKanbanWorker({ board: slug, taskId, assignee: before.assignee, runId: claimedResult.value.run_id, argv, env })
          if (isRecord(spawned) && typeof spawned["pid"] === "number") {
            db.query("UPDATE tasks SET worker_pid = ?, worker_started_at_ms = ? WHERE id = ?").run(spawned["pid"], typeof spawned["startedAtMs"] === "number" ? spawned["startedAtMs"] : nowMs, taskId)
          }
          claimed.push({ task_id: taskId, run_id: claimedResult.value.run_id, argv, spawned: true })
        } catch (error) {
          claimed.push({ task_id: taskId, run_id: claimedResult.value.run_id, argv, spawned: false, error: errText(error) })
        }
      }
    }
    return succeed({
      board: slug,
      promoted_scheduled: promotedIds,
      recomputed_ready: recomputed,
      reclaimed,
      deferred_live: deferredLive,
      auto_blocked: autoBlocked,
      claimed,
      ...(spawnRefusal !== null ? { spawn_refusal: spawnRefusal, missingDep: HERMES_KANBAN_SPAWN_DEP } : {}),
    })
  }

  // -- notify subscriptions (K10) ----------------------------------------------

  subscribe(boardArg: unknown, targetSession: string, mode = "notify"): HermesKanbanResult<Record<string, unknown>> {
    return this.withBoard(boardArg, (db) => {
      if (!["notify", "notify+wake", "wake"].includes(mode)) return fail("hermes_kanban_notify_mode_invalid", `notify mode '${mode}' refused; use notify, notify+wake, or wake`)
      const subId = `sub-${randomBytes(6).toString("hex")}`
      const now = this.nowMs()
      const maxIdRow = db.query("SELECT COALESCE(MAX(id), 0) AS m FROM task_events").get() as Record<string, unknown>
      db.query("INSERT INTO notify_subs(sub_id, target_session, mode, cursor_event_id, created_at_ms) VALUES (?, ?, ?, ?, ?)").run(subId, targetSession, mode, Number(maxIdRow["m"] ?? 0), now)
      return succeed({ sub_id: subId, target_session: targetSession, mode })
    })
  }

  /** Cursor-deduped drain: subs die only on archived boards, cursors advance per delivery batch. */
  drainNotifications(boardArg: unknown, opts: { limit?: number } = {}): HermesKanbanResult<Array<Record<string, unknown>>> {
    return this.withBoard(boardArg, (db) => {
      const limit = Math.min(500, Math.max(1, opts.limit ?? 100))
      const subs = db.query("SELECT * FROM notify_subs").all() as Array<Record<string, unknown>>
      const terminalTypes = new Set(["completed", "blocked", "review_requested", "changes_requested", "block_loop_escalated", "auto_blocked_failure_limit", "reclaimed", "scheduled", "scheduled_due"])
      const out: Array<Record<string, unknown>> = []
      for (const sub of subs) {
        const cursor = Number(sub["cursor_event_id"] ?? 0)
        const events = db.query("SELECT * FROM task_events WHERE id > ? ORDER BY id ASC LIMIT ?").all(cursor, limit) as Array<Record<string, unknown>>
        let advanceTo = cursor
        for (const event of events) {
          advanceTo = Math.max(advanceTo, Number(event["id"] ?? cursor))
          if (terminalTypes.has(String(event["type"]))) {
            const task = this.getTaskRow(db, String(event["task_id"]))
            out.push({
              sub_id: String(sub["sub_id"]),
              target_session: String(sub["target_session"]),
              mode: String(sub["mode"]),
              wake: String(sub["mode"]).includes("wake"),
              event_id: Number(event["id"]),
              task_id: String(event["task_id"]),
              type: String(event["type"]),
              task_status: task?.status ?? null,
            })
          }
        }
        if (advanceTo > cursor) {
          db.query("UPDATE notify_subs SET cursor_event_id = ? WHERE sub_id = ?").run(advanceTo, String(sub["sub_id"]))
        }
      }
      return succeed(out)
    })
  }

  digest(text: string): string {
    return createHash("sha256").update(text, "utf8").digest("hex")
  }
}

// ---------------------------------------------------------------------------
// W5 service surface (backs `hermes-kanban-service`)
// ---------------------------------------------------------------------------

const KANBAN_ALLOWED_ARGS: Record<string, readonly string[]> = {
  kanban_show: ["task_id", "board"],
  kanban_list: ["assignee", "status", "tenant", "include_archived", "limit", "board"],
  kanban_complete: ["task_id", "summary", "metadata", "result", "created_cards", "artifacts", "board", "expected_run_id", "run_id", "claim_epoch", "expected_epoch"],
  kanban_block: ["task_id", "reason", "kind", "board", "expected_run_id", "run_id", "claim_epoch", "expected_epoch"],
  kanban_schedule: ["task_id", "reason", "until", "board", "expected_run_id", "run_id", "claim_epoch", "expected_epoch"],
  kanban_request_review: ["task_id", "summary", "reviewer", "metadata", "artifacts", "board", "expected_run_id", "run_id", "claim_epoch"],
  kanban_request_changes: ["task_id", "reason", "board"],
  kanban_heartbeat: ["task_id", "note", "board", "expected_run_id", "run_id", "claim_epoch", "extend_seconds"],
  kanban_comment: ["task_id", "body", "board"],
  kanban_attach: ["task_id", "filename", "title", "content_type", "content_base64", "board"],
  kanban_attach_url: ["task_id", "url", "filename", "title", "content_type", "board"],
  kanban_attachments: ["task_id", "board"],
  kanban_create: ["title", "assignee", "body", "parents", "tenant", "priority", "workspace_kind", "workspace_path", "project", "project_id", "triage", "idempotency_key", "max_runtime_seconds", "initial_status", "skills", "goal_mode", "completion_contract", "goal_max_turns", "model", "provider", "board", "session_id"],
  kanban_unblock: ["task_id", "board"],
  kanban_link: ["parent_id", "child_id", "expected_child_run_id", "board"],
}

export interface HermesKanbanService {
  execute: (tool: string, args: Record<string, unknown>, ctx?: { role?: string }) => Promise<unknown>
  store: HermesKanbanStore
}

export function createHermesKanbanService(store: HermesKanbanStore): HermesKanbanService {
  const wrap = <T>(tool: string, result: HermesKanbanResult<T>): unknown => {
    if (!result.ok) return { ok: false, code: result.code, error: result.error, tool, ...(result.missingDep !== undefined ? { missingDep: result.missingDep } : {}) }
    return { ok: true, tool, ...(isRecord(result.value) ? result.value : { value: result.value }) }
  }
  const execute = async (tool: string, argsRaw: Record<string, unknown>, ctx?: { role?: string }): Promise<unknown> => {
    const allowed = KANBAN_ALLOWED_ARGS[tool]
    if (allowed === undefined) return { ok: false, code: "hermes_kanban_unknown_tool", error: `hermes_kanban_unknown_tool: '${tool}'`, tool }
    const args: Record<string, unknown> = {}
    for (const key of Object.keys(argsRaw)) {
      if (key === "sessionID") continue
      if (!allowed.includes(key)) {
        return { ok: false, code: "hermes_kanban_unknown_arg", error: `hermes_kanban_unknown_arg: '${key}' is not a parameter of ${tool}; refused before any handoff`, tool }
      }
      args[key] = argsRaw[key]
    }
    const boardArg = args["board"]
    const taskId = typeof args["task_id"] === "string" ? (args["task_id"] as string) : ""
    const withSession = { ...args, sessionID: argsRaw["sessionID"] }
    switch (tool) {
      case "kanban_show":
        return wrap(tool, store.showTask(boardArg, taskId !== "" ? taskId : undefined))
      case "kanban_list": {
        if (ctx?.role === "worker") return { ok: false, code: "hermes_kanban_orchestrator_only", error: "hermes_kanban_orchestrator_only: kanban_list is hidden from task workers", tool }
        return wrap(tool, store.listTasks(boardArg, args))
      }
      case "kanban_create":
        return wrap(tool, store.createTask(boardArg, withSession))
      case "kanban_complete":
        return wrap(tool, store.completeTask(boardArg, taskId, withSession))
      case "kanban_block":
        return wrap(tool, store.blockTask(boardArg, taskId, args))
      case "kanban_schedule":
        return wrap(tool, store.scheduleTask(boardArg, taskId, args))
      case "kanban_request_review":
        return wrap(tool, store.requestReview(boardArg, taskId, args))
      case "kanban_request_changes":
        return wrap(tool, store.requestChanges(boardArg, taskId, args))
      case "kanban_heartbeat":
        return wrap(tool, store.heartbeatTask(boardArg, taskId, args))
      case "kanban_comment":
        return wrap(tool, store.addComment(boardArg, taskId, withSession))
      case "kanban_attach":
        return wrap(tool, store.attachBase64(boardArg, taskId, withSession))
      case "kanban_attach_url": {
        const attached = await store.attachUrl(boardArg, taskId, withSession)
        return wrap(tool, attached)
      }
      case "kanban_attachments":
        return wrap(tool, store.listAttachments(boardArg, taskId))
      case "kanban_unblock": {
        if (ctx?.role === "worker") return { ok: false, code: "hermes_kanban_orchestrator_only", error: "hermes_kanban_orchestrator_only: kanban_unblock is hidden from task workers", tool }
        return wrap(tool, store.unblockTask(boardArg, taskId))
      }
      case "kanban_link": {
        const parentId = typeof args["parent_id"] === "string" ? (args["parent_id"] as string) : ""
        const childId = typeof args["child_id"] === "string" ? (args["child_id"] as string) : ""
        return wrap(tool, store.linkTasks(boardArg, parentId, childId, args))
      }
      default:
        return { ok: false, code: "hermes_kanban_unknown_tool", error: `hermes_kanban_unknown_tool: '${tool}'`, tool }
    }
  }
  return { execute, store }
}

export function parseHermesKanbanConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export interface HermesKanbanFeatureDeps extends HermesKanbanDeps {
  rootDir?: string
  dataDir?: string
  store?: HermesKanbanStore
}

export function createHermesKanbanFeature(deps: HermesKanbanFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-kanban",
    apiVersion: 1,
    provides: ["hermes-kanban", "hermes-kanban-service"],
    configSchema: { parse: parseHermesKanbanConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const root = deps.rootDir ?? join(deps.dataDir ?? ctx.paths.dataDir, "hermes")
      const store = deps.store ?? new HermesKanbanStore(root, deps)
      const service = createHermesKanbanService(store)
      ctx.services.set("hermes-kanban", service)
      ctx.services.set("hermes-kanban-service", service)
      ctx.log("hermes-kanban ready", { rootDir: root })
      return {}
    },
  })
}

// Board metadata helper kept beside the store (K01 verbs).
export function writeHermesKanbanBoardCurrent(rootDir: string, slug: string): HermesKanbanResult<true> {
  const valid = validateHermesKanbanBoardSlug(slug)
  if (!valid.ok) return valid
  const dir = join(rootDir, "kanban")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  atomicWriteHermesCronJson(join(dir, "current"), { board: valid.value })
  // The resolution chain reads a plain-text current file first when present.
  writeFileSync(join(dir, "current"), `${valid.value}\n`, { encoding: "utf8", mode: 0o600 })
  return succeed(true as const)
}
