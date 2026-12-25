// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` persistence/ (backend-neutral contracts,
// persistence/sqlite/_schema_ddl.py SCHEMA_SQL lines 182-534, DEFERRED_INDEX_SQL
// lines 615-771, FTS_SQL/FTS_TRIGRAM_SQL lines 802-989, SCHEMA_VERSION=35 and
// FTS_STORAGE_VERSION=3), persistence/core/errors.py (typed taxonomy),
// persistence/core/keys.py (gateway key grammar), persistence/core/context.py
// (ProfileScope), sqlite_support.py apply_wal_with_fallback,
// persistence/sqlite/_state/repair.py (bounded corruption recovery),
// storage_errors.py classify_persistence_error, storage_user_copy.py user copy,
// storage_limits.py resume/export caps, hermes_state.py deprecation shim.
// W3 rows H260-H307 (P01-P14). The only file in this wave that imports
// bun:sqlite; every other W3 file goes through this module's service surface.
//
// FTS5 availability in this runtime was probed before writing this module:
// Bun's bundled SQLite (3.53.2) creates both fts5 and the trigram tokenizer.
// When FTS5 is absent at runtime, opens skip FTS DDL and episodic search uses
// the LIKE fail-open ladder over the same canonical rows.
//
// Caller contract (P11): appendTranscriptTurn inserts the transcript rows
// BEFORE the caller performs tool side effects for that turn. Persisting
// after side effects would lose the turn exactly when a crash matters.

import { Database } from "bun:sqlite"
import { createHash, randomBytes } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  statfsSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

// ---------------------------------------------------------------------------
// Constants (P04/P05)
// ---------------------------------------------------------------------------

export const SCHEMA_VERSION = 35
export const FTS_STORAGE_VERSION = 3
export const FTS_TOOL_CONTENT_PREFIX_CHARS = 8192
export const DB_FILENAME = "state.db"
export const SESSION_JOURNAL_TABLE = "sessions_change_journal"
export const SESSION_JOURNAL_ROWS = 4096
export const SESSIONS_LIST_REVISION_KEY = "sessions_list_revision"
export const FTS_STALE_KEY = "fts_stale"
export const FTS_REBUILD_HIGH_WATER_KEY = "fts_rebuild_high_water"
export const FTS_REBUILD_PROGRESS_KEY = "fts_rebuild_progress"
export const FTS_STORAGE_VERSION_KEY = "fts_storage_version"
export const MAX_RESUME_MESSAGES = 20000
export const MAX_EXPORT_MESSAGES = 20000
export const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024
export const REPAIR_LOCK_TIMEOUT_S = 120
export const MAX_PERSISTENT_REPAIR_ATTEMPTS = 3
export const MAX_FORENSIC_BACKUPS = 3
export const REPAIR_BACKUP_MIN_FREE_BYTES = 256 * 1024 * 1024
export const REPAIR_BACKUP_FREE_FRACTION = 0.02
export const REMOVAL_RELEASE = "v0.27.0"

export const BASE_TABLES = [
  "schema_version",
  "system_prompts",
  "sessions",
  "messages",
  "tool_attempts",
  "session_model_usage",
  "runtime_epoch",
  "session_admissions",
  "worker_executions",
  "worker_receipts",
  "state_meta",
  "sessions_change_journal",
  "gateway_routing",
  "gateway_hygiene_state",
  "conversation_generations",
  "gateway_heartbeats",
  "compression_locks",
  "session_turn_leases",
  "async_delegations",
  "resumable_subagents",
] as const

export const DATA_MIGRATION_LADDER = [
  { version: 32, name: "v32-declared-shape-record" },
  { version: 33, name: "v33-retag-delegate-subagent-_delegate_from" },
  { version: 34, name: "v34-adopt-markerless-handed-off-subagent-_chat_adopted" },
  { version: 35, name: "v35-rebind-continued-subagent-_delegate_from-to-parent" },
] as const

// ---------------------------------------------------------------------------
// Error taxonomy (P01)
// ---------------------------------------------------------------------------

export type PersistenceCause =
  | "locked"
  | "compression"
  | "compression_closed"
  | "turn_lease"
  | "corrupt"
  | "fts_index"
  | "replaced"
  | "deleted_wal"
  | "disk"
  | "session_row_missing"
  | "unknown"

export class PersistenceError extends Error {
  cause: PersistenceCause = "unknown"
  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}

export class StoreUnavailable extends PersistenceError {
  override cause: PersistenceCause = "unknown"
}

export class StoreContention extends PersistenceError {
  override cause: PersistenceCause = "locked"
}

export class DiskFull extends PersistenceError {
  override cause: PersistenceCause = "disk"
}

export class CorruptStoreError extends PersistenceError {
  override cause: PersistenceCause = "corrupt"
}

export class StoreQuarantined extends CorruptStoreError {}

export class SearchIndexCorrupt extends CorruptStoreError {
  override cause: PersistenceCause = "fts_index"
}

export class StoreReplaced extends PersistenceError {
  override cause: PersistenceCause = "replaced"
}

export class DeletedWalGeneration extends StoreReplaced {
  override cause: PersistenceCause = "deleted_wal"
}

export class CompressionBusy extends PersistenceError {
  override cause: PersistenceCause = "compression"
  readonly sessionId: string
  constructor(sessionId: string, message?: string) {
    super(message ?? `Compression lease lost or busy for session '${sessionId}'`)
    this.sessionId = sessionId
  }
}

export class CompressionInProgress extends CompressionBusy {
  constructor(sessionId: string) {
    super(sessionId, `Session '${sessionId}' is being compressed by another writer`)
  }
}

export class CompressionClosed extends PersistenceError {
  override cause: PersistenceCause = "compression_closed"
  readonly sessionId: string
  readonly tip: string
  constructor(sessionId: string, tip: string) {
    super(`Session '${sessionId}' is closed by compression; adopt its live continuation before appending messages`)
    this.sessionId = sessionId
    this.tip = tip
  }
}

export class CompressionPublishRefused extends PersistenceError {
  override cause: PersistenceCause = "compression"
  readonly sessionId: string
  constructor(sessionId: string, message?: string) {
    super(message ?? `Compression publish refused for session '${sessionId}'`)
    this.sessionId = sessionId
  }
}

export class TurnLeaseLost extends PersistenceError {
  override cause: PersistenceCause = "turn_lease"
  readonly sessionId: string
  constructor(sessionId: string, message?: string) {
    super(message ?? `Session turn lease lost; refusing transcript write for '${sessionId}'`)
    this.sessionId = sessionId
  }
}

export class AdminUnsupported extends PersistenceError {
  readonly capability: string
  constructor(capability: string) {
    super(`backend does not support capability '${capability}'`)
    this.capability = capability
  }
}

export class ExportTooLarge extends PersistenceError {
  readonly sessionId: string
  readonly messageCount: number
  readonly limit: number
  constructor(sessionId: string, messageCount: number, limit: number) {
    super(
      `Session '${sessionId}' has more than ${limit.toLocaleString("en-US")} exportable messages; ` +
        "the JSON/JSONL backup is built in memory and capped per session. Use the dashboard Sessions page's streaming " +
        "Export action, or set sessions.max_export_messages: 0 in config.yaml to disable the guard.",
    )
    this.sessionId = sessionId
    this.messageCount = messageCount
    this.limit = limit
  }
}

// ---------------------------------------------------------------------------
// Profile scope and gateway key grammar (P13)
// ---------------------------------------------------------------------------

export interface ProfileScope {
  profileDir: string
  name: string
  homeKey: string
}

export function makeProfileScope(profileDir: string, name = "default"): ProfileScope {
  if (typeof profileDir !== "string" || profileDir.trim() === "") {
    throw new StoreUnavailable("ProfileScope.profile_dir must be non-empty")
  }
  if (typeof name !== "string" || name.trim() === "") {
    throw new StoreUnavailable("ProfileScope.name must be non-empty")
  }
  const dir = resolve(profileDir)
  return { profileDir: dir, name, homeKey: dir }
}

export function profileFromSessionKeyNamespace(namespace: string): string {
  if (namespace === "main") return "default"
  return namespace === "main~" ? "main" : namespace
}

export function sessionKeyProfile(sessionKey: unknown): string | null {
  if (typeof sessionKey !== "string") return null
  const parts = sessionKey.split(":")
  if (parts.length < 3 || parts[0] !== "agent" || !parts[1]) return null
  return profileFromSessionKeyNamespace(parts[1])
}

export function sessionKeyNamespaceForProfile(profile: string): string {
  if (profile === "default") return "main"
  if (profile === "main") return "main~"
  return profile
}

export function buildGatewaySessionKey(profile: string, rest: readonly string[]): string {
  const ns = sessionKeyNamespaceForProfile(profile)
  return ["agent", ns, ...rest].join(":")
}

// ---------------------------------------------------------------------------
// Error classification and user copy (P09)
// ---------------------------------------------------------------------------

const SQLITE_CORRUPT_VTAB = 267
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6
const SQLITE_CONSTRAINT_FOREIGNKEY = 787

function errorCodeOf(cause: unknown): number | null {
  if (cause === null || typeof cause !== "object") return null
  const rec = cause as Record<string, unknown>
  for (const key of ["sqlite_errorcode", "errcode", "code", "extendedCode"]) {
    const value = rec[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value)
  }
  return null
}

function errorTextOf(cause: unknown): string {
  if (cause === null || cause === undefined) return ""
  if (cause instanceof Error) return cause.message
  return String(cause)
}

const DISK_FULL_MARKERS = [
  "no space left on device",
  "not enough space",
  "database or disk is full",
  "disk full",
  "full disk",
  "enospc",
  "disk quota exceeded",
]
const CORRUPTION_MARKERS = ["malformed", "file is not a database", "not a database", "database corruption"]
const FTS_OBJECT_RE = /\bmessages_fts\w*/

export function isFtsScopedCorruption(cause: unknown): boolean {
  if (cause === null || cause === undefined) return false
  const code = errorCodeOf(cause)
  if (code !== null) return code === SQLITE_CORRUPT_VTAB
  const text = errorTextOf(cause).toLowerCase()
  if (!FTS_OBJECT_RE.test(text)) return false
  if (text.startsWith("fts5:") && text.includes("corrupt")) return true
  return CORRUPTION_MARKERS.some((m) => text.includes(m))
}

export function isDiskFullCause(cause: unknown): boolean {
  if (cause === null || cause === undefined) return false
  if (cause instanceof DiskFull) return true
  if (cause instanceof Error) {
    const errno = (cause as NodeJS.ErrnoException).code
    if (errno === "ENOSPC" || errno === "EDQUOT") return true
  }
  const text = errorTextOf(cause).toLowerCase()
  return DISK_FULL_MARKERS.some((m) => text.includes(m))
}

/**
 * Buckets a storage failure. Order mirrors storage_errors.py: a typed
 * PersistenceError cause wins, then FTS-scoped result code, then lock result
 * codes, then phrase; corruption phrases are checked before disk phrases
 * because "database disk image is malformed" contains "disk".
 */
export function classifyStorageError(cause: unknown): PersistenceCause {
  if (cause === null || cause === undefined) return "unknown"
  if (cause instanceof PersistenceError && cause.cause !== "unknown") return cause.cause
  if (isFtsScopedCorruption(cause)) return "fts_index"
  const code = errorCodeOf(cause)
  if (code !== null && (code & 0xff) === SQLITE_BUSY) return "locked"
  if (code !== null && (code & 0xff) === SQLITE_LOCKED) return "locked"
  if (code === SQLITE_CONSTRAINT_FOREIGNKEY) return "session_row_missing"
  const text = errorTextOf(cause).toLowerCase()
  if (text.includes("turn lease")) return "turn_lease"
  if (text.includes("closed by compression")) return "compression_closed"
  if (text.includes("being compressed") || text.includes("compression lease")) return "compression"
  if (text.includes("deleted state.db-wal") || text.includes("deleted state.db-shm")) return "deleted_wal"
  if (text.includes("was replaced underneath")) return "replaced"
  if (CORRUPTION_MARKERS.some((m) => text.includes(m))) return "corrupt"
  if (text.includes("locked") || text.includes("busy")) return "locked"
  if (text.includes("foreign key constraint failed")) return "session_row_missing"
  if (isDiskFullCause(cause) || text.includes("disk") || text.includes("readonly") || text.includes("read-only")) {
    return "disk"
  }
  return "unknown"
}

export interface StorageUserCopy {
  cause: PersistenceCause
  code: string
  gloss: string
  remedy: string
}

export function storageUserCopy(cause: unknown, opts: { profileArg?: string } = {}): StorageUserCopy {
  const bucket = classifyStorageError(cause)
  const profileArg = opts.profileArg ?? ""
  const doctor = `Run \`hermes ${profileArg}doctor --fix\` to diagnose and repair.`
  const table: Record<string, { code: string; gloss: string; remedy: string }> = {
    locked: {
      code: "storage_locked",
      gloss: "the session database is locked by another Hermes process",
      remedy: `Wait a moment and try again; if it persists, stop the other Hermes process (\`hermes ${profileArg}gateway stop\`).`,
    },
    disk: {
      code: isDiskFullCause(cause) ? "disk_full" : "storage_readonly",
      gloss: isDiskFullCause(cause) ? "the disk is full" : "the session database file is read-only or not writable",
      remedy: isDiskFullCause(cause) ? "Free some disk space, then try again." : doctor,
    },
    corrupt: {
      code: "storage_corrupt",
      gloss: "the session database file is damaged",
      remedy: `${doctor} Recovery: \`hermes ${profileArg}sessions recover --source <state.db> --inspect-only\`.`,
    },
    session_row_missing: {
      code: "storage_session_missing",
      gloss: "this session's database row was deleted while the chat was still open and could not be recreated",
      remedy: `Try again; if it persists, run \`hermes ${profileArg}doctor\`.`,
    },
    fts_index: {
      code: "storage_index_corrupt",
      gloss: "the session search index is damaged (the messages themselves are intact)",
      remedy: `Run \`hermes ${profileArg}doctor --fix\` (or \`hermes ${profileArg}sessions repair\`) to rebuild it.`,
    },
    replaced: {
      code: "storage_replaced",
      gloss: "the session database file was replaced while Hermes was running",
      remedy: `Stop Hermes (\`hermes ${profileArg}gateway stop\`), run \`hermes ${profileArg}doctor\`, then start it again.`,
    },
    deleted_wal: {
      code: "storage_replaced",
      gloss: "another Hermes process still holds an old copy of the session database's write-ahead log, so Hermes stopped writing to keep the file safe",
      remedy: `Nothing is lost. Quit every Hermes process on this profile (Desktop app, \`hermes ${profileArg}gateway stop\`, dashboard, cron), run \`hermes ${profileArg}doctor\`, then start Hermes again. Do not run \`doctor --fix\` or delete any state.db files while they run. Guide: https://hermes-agent.nousresearch.com/docs/user-guide/session-storage-recovery`,
    },
    compression: {
      code: "storage_busy",
      gloss: "another process is compressing this session",
      remedy: "Send your message again once compression finishes.",
    },
    compression_closed: {
      code: "storage_session_rotated",
      gloss: "this session was rotated by context compression",
      remedy: "Refresh the client (or start a new turn) and send your message again.",
    },
    turn_lease: {
      code: "storage_busy",
      gloss: "another Hermes process took over this session",
      remedy: "Wait for it to finish, then send your message again.",
    },
    unknown: {
      code: "storage_unavailable",
      gloss: "the session database could not be opened",
      remedy: doctor,
    },
  }
  const row = table[bucket] ?? table["unknown"]!
  return { cause: bucket, code: row.code, gloss: row.gloss, remedy: row.remedy }
}

function sessionsLimit(config: unknown, key: "max_resume_messages" | "max_export_messages", fallback: number): number {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return fallback
  const sessions = (config as Record<string, unknown>)["sessions"]
  if (sessions === null || typeof sessions !== "object" || Array.isArray(sessions)) return fallback
  const value = (sessions as Record<string, unknown>)[key]
  if (value === null || value === undefined) return fallback
  const limit = Number(value)
  return Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : fallback
}

export function resolvedMaxResumeMessages(config?: unknown): number {
  return sessionsLimit(config, "max_resume_messages", MAX_RESUME_MESSAGES)
}

export function resolvedMaxExportMessages(config?: unknown): number {
  return sessionsLimit(config, "max_export_messages", MAX_EXPORT_MESSAGES)
}

// ---------------------------------------------------------------------------
// Schema DDL (P04/P05/P07), ported from _schema_ddl.py
// ---------------------------------------------------------------------------

const POLICY_PREFIX = "gateway.local_policy.v1:"

export const SUPERSEDED_ORIGINAL_SQL =
  "(m.active = 0 AND m.compacted = 0 AND m.message_uid IS NOT NULL AND EXISTS (" +
  "SELECT 1 FROM messages twin WHERE twin.session_id = m.session_id AND twin.message_uid = m.message_uid " +
  "AND twin.id <> m.id AND (twin.active = 1 OR twin.compacted = 1) AND twin.content IS NOT m.content))"

const JSON_EXTRACT_MODEL_CONFIG = (path: string): string =>
  `json_extract(CASE WHEN json_valid(model_config) THEN model_config ELSE json_object() END, '${path}')`

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS system_prompts (hash TEXT PRIMARY KEY, prompt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    runtime_revision INTEGER NOT NULL DEFAULT 0,
    runtime_generation INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    created_source TEXT,
    user_id TEXT,
    session_key TEXT,
    chat_id TEXT,
    chat_type TEXT,
    thread_id TEXT,
    display_name TEXT,
    origin_json TEXT,
    expiry_finalized INTEGER DEFAULT 0,
    model TEXT,
    model_config TEXT,
    system_prompt TEXT,
    system_prompt_hash TEXT,
    parent_session_id TEXT,
    started_at REAL NOT NULL,
    ended_at REAL,
    end_reason TEXT,
    message_count INTEGER DEFAULT 0,
    tool_call_count INTEGER DEFAULT 0,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cache_read_tokens INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    reasoning_tokens INTEGER DEFAULT 0,
    cwd TEXT,
    git_branch TEXT,
    git_repo_root TEXT,
    git_metadata_generation INTEGER NOT NULL DEFAULT 0,
    billing_provider TEXT,
    billing_base_url TEXT,
    billing_mode TEXT,
    estimated_cost_usd REAL,
    actual_cost_usd REAL,
    cost_status TEXT,
    cost_source TEXT,
    pricing_version TEXT,
    title TEXT,
    title_source TEXT,
    last_activity_at REAL,
    last_activity_description TEXT,
    last_activity_provenance TEXT,
    api_call_count INTEGER DEFAULT 0,
    handoff_state TEXT,
    handoff_platform TEXT,
    handoff_error TEXT,
    compression_failure_cooldown_until REAL,
    compression_failure_error TEXT,
    compression_fallback_streak INTEGER NOT NULL DEFAULT 0,
    compression_ineffective_count INTEGER NOT NULL DEFAULT 0,
    compression_recovery_deadline REAL,
    compression_overload_streak INTEGER NOT NULL DEFAULT 0,
    profile_name TEXT,
    transport_profile TEXT,
    rewind_count INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    auto_archived INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    last_read_at REAL,
    tool_names TEXT,
    transcript_revision INTEGER NOT NULL DEFAULT 0,
    prompt_cache_clock TEXT,
    project_id TEXT,
    FOREIGN KEY (parent_session_id) REFERENCES sessions(id),
    FOREIGN KEY (system_prompt_hash) REFERENCES system_prompts(hash)
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    role TEXT NOT NULL,
    content TEXT,
    tool_call_id TEXT,
    tool_calls TEXT,
    tool_name TEXT,
    effect_disposition TEXT,
    timestamp REAL NOT NULL,
    token_count INTEGER,
    finish_reason TEXT,
    reasoning TEXT,
    reasoning_content TEXT,
    reasoning_details TEXT,
    codex_reasoning_items TEXT,
    codex_message_items TEXT,
    platform_message_id TEXT,
    observed INTEGER DEFAULT 0,
    _compressed_summary INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    compacted INTEGER NOT NULL DEFAULT 0,
    api_content TEXT,
    display_kind TEXT,
    display_metadata TEXT,
    display_identity BLOB,
    display_order INTEGER,
    message_uid TEXT,
    absorbed_message_uids TEXT,
    tool_call_uids TEXT,
    tool_call_uid TEXT
);
CREATE TABLE IF NOT EXISTS tool_attempts (
    request_row INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    call_uid TEXT NOT NULL,
    attempt_uid TEXT NOT NULL,
    PRIMARY KEY (request_row, call_uid, attempt_uid)
);
CREATE TABLE IF NOT EXISTS session_model_usage (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    billing_provider TEXT NOT NULL DEFAULT '',
    billing_base_url TEXT NOT NULL DEFAULT '',
    billing_mode TEXT NOT NULL DEFAULT '',
    task TEXT NOT NULL DEFAULT '',
    api_call_count INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL NOT NULL DEFAULT 0,
    actual_cost_usd REAL NOT NULL DEFAULT 0,
    cost_status TEXT,
    cost_source TEXT,
    first_seen REAL,
    last_seen REAL,
    PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task)
);
CREATE TABLE IF NOT EXISTS runtime_epoch (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    epoch INTEGER NOT NULL CHECK (epoch > 0),
    instance_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_admissions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    admission_id TEXT NOT NULL UNIQUE,
    request_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
    lineage_json TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    intent TEXT NOT NULL CHECK (intent IN ('queue','steer','redirect')),
    status TEXT NOT NULL CHECK (status IN ('queued','started','unknown','terminal')),
    outcome TEXT,
    owner_epoch INTEGER,
    generation INTEGER,
    transcript_mark INTEGER,
    UNIQUE (principal_id, target_session_id, request_id),
    CHECK (status != 'started' OR (owner_epoch IS NOT NULL AND generation IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS session_admissions_pending ON session_admissions(target_session_id, status, seq);
CREATE INDEX IF NOT EXISTS idx_session_admissions_cron_request
    ON session_admissions(principal_id, request_id, target_session_id) WHERE principal_id = 'cron-owner';
CREATE TABLE IF NOT EXISTS worker_executions (
    execution_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
    kind TEXT NOT NULL CHECK (kind IN ('cron','child','compute','kanban')),
    owner_epoch INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('registered','running','unknown','terminal')),
    adoption_digest TEXT NOT NULL,
    last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0)
);
CREATE INDEX IF NOT EXISTS idx_worker_executions_session_status ON worker_executions(session_id, status);
CREATE TABLE IF NOT EXISTS worker_receipts (
    execution_id TEXT NOT NULL REFERENCES worker_executions(execution_id) ON DELETE RESTRICT,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    payload_digest TEXT NOT NULL,
    result_json TEXT NOT NULL,
    PRIMARY KEY (execution_id, sequence)
);
CREATE TABLE IF NOT EXISTS state_meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS ${SESSION_JOURNAL_TABLE} (revision INTEGER PRIMARY KEY, session_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS gateway_routing (
    scope TEXT NOT NULL DEFAULT '',
    session_key TEXT NOT NULL,
    entry_json TEXT NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (scope, session_key)
);
CREATE TABLE IF NOT EXISTS gateway_hygiene_state (session_key TEXT PRIMARY KEY, failure_streak INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS conversation_generations (
    source TEXT NOT NULL,
    session_key TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (source, session_key)
);
CREATE TABLE IF NOT EXISTS gateway_heartbeats (
    backend_id TEXT PRIMARY KEY,
    pid INTEGER NOT NULL,
    started_at REAL NOT NULL,
    last_heartbeat REAL NOT NULL,
    profile TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS compression_locks (
    session_id TEXT PRIMARY KEY,
    holder TEXT NOT NULL,
    acquired_at REAL NOT NULL,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS session_turn_leases (
    conversation_id TEXT PRIMARY KEY,
    holder TEXT NOT NULL,
    acquired_at REAL NOT NULL,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS async_delegations (
    delegation_id TEXT PRIMARY KEY,
    origin_session TEXT NOT NULL,
    origin_ui_session_id TEXT NOT NULL DEFAULT '',
    parent_session_id TEXT,
    state TEXT NOT NULL,
    dispatched_at REAL NOT NULL,
    completed_at REAL,
    updated_at REAL NOT NULL,
    event_json TEXT,
    result_json TEXT,
    delivery_state TEXT NOT NULL DEFAULT 'pending',
    delivery_attempts INTEGER NOT NULL DEFAULT 0,
    delivered_at REAL,
    owner_pid INTEGER,
    owner_started_at INTEGER,
    task_json TEXT,
    owner_execution_id TEXT,
    delivery_claim TEXT,
    delivery_claimed_at REAL,
    origin_session_id TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS resumable_subagents (
    subagent_id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    stop_cause TEXT,
    owner_pid INTEGER,
    owner_started_at INTEGER,
    record_json TEXT NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    expires_at REAL
);
CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source);
CREATE INDEX IF NOT EXISTS idx_sessions_source_id ON sessions(source, id);
CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_assistant_calls_by_session
    ON messages(session_id) WHERE role = 'assistant' AND tool_calls IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_compression_locks_expires ON compression_locks(expires_at);
CREATE INDEX IF NOT EXISTS idx_session_turn_leases_expires ON session_turn_leases(expires_at);
CREATE INDEX IF NOT EXISTS idx_session_model_usage_session ON session_model_usage(session_id);
CREATE INDEX IF NOT EXISTS idx_session_model_usage_model ON session_model_usage(model);
CREATE INDEX IF NOT EXISTS idx_async_delegations_delivery ON async_delegations(delivery_state, completed_at);
INSERT OR IGNORE INTO schema_version(version) VALUES (0);
`

const LIST_REVISION_NOW = `(SELECT CAST(value AS INTEGER) FROM state_meta WHERE key = '${SESSIONS_LIST_REVISION_KEY}')`
const PROJECTION_FIELDS = [
  "id", "source", "session_key", "display_name", "model", "parent_session_id", "started_at", "ended_at",
  "end_reason", "message_count", "tool_call_count", "cwd", "git_branch", "git_repo_root", "title",
  "title_source", "profile_name", "archived", "pinned", "hidden", "last_read_at", "handoff_state", "project_id",
]

function listRevisionBump(row: string): string {
  return [
    `INSERT INTO state_meta(key, value) VALUES ('${SESSIONS_LIST_REVISION_KEY}', 1)`,
    `ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;`,
    `INSERT OR REPLACE INTO ${SESSION_JOURNAL_TABLE}(revision, session_id) VALUES (${LIST_REVISION_NOW}, ${row}.id);`,
    `DELETE FROM ${SESSION_JOURNAL_TABLE} WHERE revision <= ${LIST_REVISION_NOW} - ${SESSION_JOURNAL_ROWS} OR revision > ${LIST_REVISION_NOW};`,
  ].join("\n")
}

const DEFERRED_SQL = `
DROP TRIGGER IF EXISTS sessions_list_revision_insert;
CREATE TRIGGER IF NOT EXISTS sessions_list_revision_insert AFTER INSERT ON sessions BEGIN
${listRevisionBump("new")}
END;
DROP TRIGGER IF EXISTS sessions_list_revision_delete;
CREATE TRIGGER IF NOT EXISTS sessions_list_revision_delete AFTER DELETE ON sessions BEGIN
${listRevisionBump("old")}
END;
DROP TRIGGER IF EXISTS sessions_list_revision_update;
CREATE TRIGGER IF NOT EXISTS sessions_list_revision_update AFTER UPDATE OF ${PROJECTION_FIELDS.join(", ")} ON sessions
WHEN ${PROJECTION_FIELDS.map((f) => `old.${f} IS NOT new.${f}`).join(" OR ")} BEGIN
${listRevisionBump("new")}
END;
DROP TRIGGER IF EXISTS sessions_runtime_ledger_delete_guard;
CREATE TRIGGER IF NOT EXISTS sessions_runtime_ledger_delete_guard BEFORE DELETE ON sessions
WHEN EXISTS (SELECT 1 FROM session_admissions WHERE target_session_id = old.id)
  OR EXISTS (SELECT 1 FROM worker_executions WHERE session_id = old.id)
BEGIN
    SELECT RAISE(ABORT, 'Refused to delete a session that has gateway runtime history: state.db was upgraded by a newer Hermes, and this older Hermes cannot delete such sessions. Downgrading is unsupported. Run hermes update to go back to the newer release, or restore the pre-update snapshot: https://hermes-agent.nousresearch.com/docs/getting-started/updating#rolling-back-to-an-older-release');
END;
DROP TRIGGER IF EXISTS messages_transcript_revision_update;
CREATE TRIGGER IF NOT EXISTS messages_transcript_revision_update
AFTER UPDATE OF role, content, api_content, tool_calls, tool_call_id, tool_name, reasoning, reasoning_content, reasoning_details ON messages
BEGIN UPDATE sessions SET transcript_revision = transcript_revision + 1 WHERE id = new.session_id; END;
DROP TRIGGER IF EXISTS messages_display_revision_update;
CREATE TRIGGER IF NOT EXISTS messages_display_revision_update
AFTER UPDATE OF codex_reasoning_items, codex_message_items, display_kind, display_metadata ON messages
BEGIN UPDATE sessions SET transcript_revision = transcript_revision + 1 WHERE id = new.session_id; END;
CREATE INDEX IF NOT EXISTS idx_messages_session_active ON messages(session_id, active, timestamp);
CREATE INDEX IF NOT EXISTS idx_messages_display_page ON messages(session_id, display_order, active DESC, id DESC) WHERE active = 1 OR compacted = 1;
CREATE INDEX IF NOT EXISTS idx_messages_display_backfill ON messages(session_id) WHERE (display_order IS NULL OR display_identity IS NULL) AND (active = 1 OR compacted = 1);
CREATE INDEX IF NOT EXISTS idx_messages_display_identity ON messages(session_id, display_identity, display_order) WHERE display_identity IS NOT NULL AND (active = 1 OR compacted = 1);
DROP TRIGGER IF EXISTS messages_message_uid_insert;
CREATE TRIGGER IF NOT EXISTS messages_message_uid_insert AFTER INSERT ON messages WHEN new.message_uid IS NULL
BEGIN UPDATE messages SET message_uid = lower(hex(randomblob(16))) WHERE id = new.id; END;
DROP TRIGGER IF EXISTS messages_display_order_insert;
CREATE TRIGGER IF NOT EXISTS messages_display_order_insert AFTER INSERT ON messages WHEN new.display_order IS NULL
BEGIN
    UPDATE messages SET display_order = COALESCE((
        SELECT display_order FROM messages
        WHERE session_id = new.session_id AND id <> new.id
          AND (active = 1 OR compacted = 1)
          AND display_identity = new.display_identity AND display_order IS NOT NULL
        ORDER BY display_order LIMIT 1
    ), new.id) WHERE id = new.id;
END;
DROP TRIGGER IF EXISTS messages_display_visibility_update;
CREATE TRIGGER IF NOT EXISTS messages_display_visibility_update
AFTER UPDATE OF active, compacted ON messages
WHEN (new.active = 1 OR new.compacted = 1) <> (old.active = 1 OR old.compacted = 1)
BEGIN
    UPDATE messages SET display_order = MIN(new.id, COALESCE((
        SELECT display_order FROM messages
        WHERE session_id = new.session_id AND id <> new.id
          AND (active = 1 OR compacted = 1)
          AND display_identity = new.display_identity AND display_order IS NOT NULL
        ORDER BY display_order LIMIT 1
    ), new.id)) WHERE id = new.id AND (new.active = 1 OR new.compacted = 1);
    UPDATE messages SET display_order = (SELECT display_order FROM messages WHERE id = new.id)
    WHERE session_id = new.session_id AND id <> new.id AND (active = 1 OR compacted = 1)
      AND display_identity = new.display_identity AND (new.active = 1 OR new.compacted = 1);
    UPDATE messages SET display_order = (
        SELECT MIN(peer.id) FROM messages AS peer
        WHERE peer.session_id = old.session_id AND (peer.active = 1 OR peer.compacted = 1)
          AND peer.display_identity = old.display_identity
    ) WHERE session_id = old.session_id AND (active = 1 OR compacted = 1)
      AND display_identity = old.display_identity AND NOT (new.active = 1 OR new.compacted = 1);
END;
DROP TRIGGER IF EXISTS messages_display_identity_update;
CREATE TRIGGER IF NOT EXISTS messages_display_identity_update
AFTER UPDATE OF role, content, timestamp, tool_call_id, tool_calls, tool_name, display_kind ON messages
WHEN new.role IS NOT old.role OR new.content IS NOT old.content OR new.timestamp IS NOT old.timestamp
  OR new.tool_call_id IS NOT old.tool_call_id OR new.tool_calls IS NOT old.tool_calls
  OR new.tool_name IS NOT old.tool_name OR (new.display_kind IS NOT old.display_kind AND new.role = 'user')
BEGIN
    UPDATE messages SET display_identity = NULL, display_order = NULL
    WHERE id = new.id OR (
        session_id = old.session_id AND display_identity = old.display_identity
        AND (active = 1 OR compacted = 1)
    );
END;
DROP TRIGGER IF EXISTS messages_display_identity_delete;
CREATE TRIGGER IF NOT EXISTS messages_display_identity_delete AFTER DELETE ON messages WHEN old.active = 1 OR old.compacted = 1
BEGIN
    UPDATE messages SET display_order = (
        SELECT MIN(peer.id) FROM messages AS peer
        WHERE peer.session_id = old.session_id AND (peer.active = 1 OR peer.compacted = 1)
          AND peer.display_identity = old.display_identity
    ) WHERE session_id = old.session_id AND (active = 1 OR compacted = 1)
      AND display_identity = old.display_identity;
END;
CREATE INDEX IF NOT EXISTS idx_messages_active_null ON messages(active) WHERE active IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_session_uid ON messages(session_id, message_uid) WHERE active = 1;
CREATE INDEX IF NOT EXISTS idx_sessions_session_key ON sessions(session_key, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_gateway_peer ON sessions(source, user_id, chat_id, chat_type, thread_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_handoff_state ON sessions(handoff_state, started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_system_prompt_hash ON sessions(system_prompt_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_tool_names ON sessions(tool_names);
CREATE INDEX IF NOT EXISTS idx_sessions_effective_activity ON sessions(COALESCE(last_activity_at, started_at) DESC, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_local_created_started ON sessions(created_source, started_at DESC) WHERE source = 'local';
CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_model_config_key_live ON sessions(started_at DESC)
    WHERE json_extract((CASE WHEN json_valid(model_config) THEN model_config ELSE json_object() END), '$.cron_inbox') IS NOT NULL
      AND COALESCE(end_reason, '') != 'compression';
CREATE INDEX IF NOT EXISTS idx_state_meta_local_lineage ON state_meta((CASE WHEN key GLOB '${POLICY_PREFIX}*' AND json_valid(value) THEN json_array_length(value, '$.lineage') END));
CREATE INDEX IF NOT EXISTS idx_state_meta_local_policy_target
    ON state_meta(key, (CASE WHEN json_valid(value) THEN json_extract(value, '$.entry.session_id') END))
    WHERE key GLOB '${POLICY_PREFIX}*';
CREATE INDEX IF NOT EXISTS idx_state_meta_local_target ON state_meta (
    CAST(CASE WHEN json_valid(value) THEN json_extract(value, '$.entry.session_id') END AS TEXT)
) WHERE key GLOB '${POLICY_PREFIX}*';
`

const FTS_INDEXED_NEW = `CASE WHEN new.role = 'tool' THEN substr(COALESCE(new.content, ''), 1, ${FTS_TOOL_CONTENT_PREFIX_CHARS}) ELSE new.content END`
const FTS_INDEXED_OLD = `CASE WHEN old.role = 'tool' THEN substr(COALESCE(old.content, ''), 1, ${FTS_TOOL_CONTENT_PREFIX_CHARS}) ELSE old.content END`
const REBUILD_GATE_NEW = `(new.id > COALESCE((SELECT CAST(value AS INTEGER) FROM state_meta WHERE key = '${FTS_REBUILD_HIGH_WATER_KEY}'), -1) OR new.id <= COALESCE((SELECT CAST(value AS INTEGER) FROM state_meta WHERE key = '${FTS_REBUILD_PROGRESS_KEY}'), -1))`
const REBUILD_GATE_OLD = `(old.id > COALESCE((SELECT CAST(value AS INTEGER) FROM state_meta WHERE key = '${FTS_REBUILD_HIGH_WATER_KEY}'), -1) OR old.id <= COALESCE((SELECT CAST(value AS INTEGER) FROM state_meta WHERE key = '${FTS_REBUILD_PROGRESS_KEY}'), -1))`
const TRIGRAM_SESSION = (alias: string): string =>
  `${alias}source NOT IN ('cron', 'subagent') AND ${JSON_EXTRACT_MODEL_CONFIG("$._delegate_from").replace("model_config", `${alias}model_config`)} IS NULL`

const FTS_SQL = `
CREATE VIEW IF NOT EXISTS messages_fts_src AS
    SELECT id,
           CASE WHEN role = 'tool' THEN substr(COALESCE(content, ''), 1, ${FTS_TOOL_CONTENT_PREFIX_CHARS}) ELSE content END AS content,
           tool_name, tool_calls
    FROM messages;
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    content, tool_name, tool_calls,
    content='messages_fts_src', content_rowid='id'
);
CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages WHEN ${REBUILD_GATE_NEW}
BEGIN
    INSERT INTO messages_fts(rowid, content, tool_name, tool_calls)
    VALUES (new.id, ${FTS_INDEXED_NEW}, new.tool_name, new.tool_calls);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages WHEN ${REBUILD_GATE_OLD}
BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, tool_name, tool_calls)
    VALUES ('delete', old.id, ${FTS_INDEXED_OLD}, old.tool_name, old.tool_calls);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_update
AFTER UPDATE OF content, tool_name, tool_calls, role ON messages
WHEN (old.content IS NOT new.content OR old.tool_name IS NOT new.tool_name OR old.tool_calls IS NOT new.tool_calls OR old.role IS NOT new.role)
 AND ${REBUILD_GATE_OLD}
BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, tool_name, tool_calls)
    VALUES ('delete', old.id, ${FTS_INDEXED_OLD}, old.tool_name, old.tool_calls);
    INSERT INTO messages_fts(rowid, content, tool_name, tool_calls)
    VALUES (new.id, ${FTS_INDEXED_NEW}, new.tool_name, new.tool_calls);
END;
CREATE VIEW IF NOT EXISTS messages_fts_trigram_src AS
    SELECT m.id, m.role, m.content, m.tool_name
    FROM messages AS m JOIN sessions AS s ON s.id = m.session_id
    WHERE m.role <> 'tool' AND ${TRIGRAM_SESSION("s.")};
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts_trigram USING fts5(
    content, tool_name,
    content='messages_fts_trigram_src', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS messages_fts_trigram_insert AFTER INSERT ON messages
WHEN new.role <> 'tool'
   AND EXISTS (SELECT 1 FROM sessions WHERE id = new.session_id AND ${TRIGRAM_SESSION("")})
   AND ${REBUILD_GATE_NEW}
BEGIN
    INSERT INTO messages_fts_trigram(rowid, content, tool_name) VALUES (new.id, new.content, new.tool_name);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_trigram_delete AFTER DELETE ON messages
WHEN old.role <> 'tool'
   AND EXISTS (SELECT 1 FROM sessions WHERE id = old.session_id AND ${TRIGRAM_SESSION("")})
   AND ${REBUILD_GATE_OLD}
BEGIN
    INSERT INTO messages_fts_trigram(messages_fts_trigram, rowid, content, tool_name)
    VALUES ('delete', old.id, old.content, old.tool_name);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_trigram_update
AFTER UPDATE OF content, tool_name, role ON messages
WHEN (old.content IS NOT new.content OR old.tool_name IS NOT new.tool_name OR old.role IS NOT new.role)
 AND ${REBUILD_GATE_OLD}
BEGIN
    INSERT INTO messages_fts_trigram(messages_fts_trigram, rowid, content, tool_name)
    SELECT 'delete', old.id, old.content, old.tool_name
    WHERE old.role <> 'tool' AND EXISTS (SELECT 1 FROM sessions WHERE id = old.session_id AND ${TRIGRAM_SESSION("")});
    INSERT INTO messages_fts_trigram(rowid, content, tool_name)
    SELECT new.id, new.content, new.tool_name
    WHERE new.role <> 'tool' AND EXISTS (SELECT 1 FROM sessions WHERE id = new.session_id AND ${TRIGRAM_SESSION("")});
END;
`

// ---------------------------------------------------------------------------
// WAL policy (P06)
// ---------------------------------------------------------------------------

export type JournalMode = "wal" | "delete"

export function applyWalWithFallback(db: Database): JournalMode {
  try {
    db.exec("PRAGMA journal_mode=WAL")
    db.exec(`PRAGMA journal_size_limit=${WAL_SIZE_LIMIT_BYTES}`)
    db.exec("PRAGMA synchronous=FULL")
    return "wal"
  } catch (error) {
    const text = errorTextOf(error).toLowerCase()
    const incompat = ["locking protocol", "not authorized", "disk i/o error"].some((m) => text.includes(m))
    if (!incompat) throw error
    db.exec("PRAGMA journal_mode=DELETE")
    db.exec("PRAGMA synchronous=FULL")
    return "delete"
  }
}

function probeFts5(db: Database): boolean {
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS hermes_fts_probe USING fts5(x)")
    db.exec("DROP TABLE IF EXISTS hermes_fts_probe")
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS hermes_tri_probe USING fts5(x, tokenize='trigram')")
    db.exec("DROP TABLE IF EXISTS hermes_tri_probe")
    return true
  } catch {
    return false
  }
}

/** Parses declared columns out of SCHEMA_SQL (the single source of truth), for reconcile. */
function parseDeclaredColumns(): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>()
  const bodies: Array<{ table: string; body: string }> = []
  let cursor = 0
  while (cursor < SCHEMA_SQL.length) {
    const start = SCHEMA_SQL.indexOf("CREATE TABLE IF NOT EXISTS ", cursor)
    if (start === -1) break
    const nameStart = start + "CREATE TABLE IF NOT EXISTS ".length
    const openParen = SCHEMA_SQL.indexOf("(", nameStart)
    if (openParen === -1) break
    const table = SCHEMA_SQL.slice(nameStart, openParen).trim()
    let depth = 0
    let inQuote = false
    let end = -1
    for (let i = openParen; i < SCHEMA_SQL.length; i += 1) {
      const ch = SCHEMA_SQL[i]!
      if (inQuote) {
        if (ch === "'") inQuote = false
        continue
      }
      if (ch === "'") inQuote = true
      else if (ch === "(") depth += 1
      else if (ch === ")") {
        depth -= 1
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    if (end === -1) break
    bodies.push({ table, body: SCHEMA_SQL.slice(openParen + 1, end) })
    cursor = end + 1
  }
  for (const { table, body: rawBody } of bodies) {
    const body = rawBody
      .split("\n")
      .map((line) => line.replace(/--.*$/, ""))
      .join("\n")
    const cols = new Map<string, string>()
    let depth = 0
    let current = ""
    const parts: string[] = []
    for (const ch of body) {
      if (ch === "(") depth += 1
      if (ch === ")") depth -= 1
      if (ch === "," && depth === 0) {
        parts.push(current)
        current = ""
      } else {
        current += ch
      }
    }
    if (current.trim()) parts.push(current)
    for (const part of parts) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const upper = trimmed.toUpperCase()
      if (
        upper.startsWith("PRIMARY KEY") ||
        upper.startsWith("FOREIGN KEY") ||
        upper.startsWith("UNIQUE") ||
        upper.startsWith("CHECK") ||
        upper.startsWith("CONSTRAINT")
      ) {
        continue
      }
      const nameMatch = /^"?([A-Za-z_][A-Za-z0-9_]*)"?\s+([\s\S]*)$/.exec(trimmed)
      if (!nameMatch) continue
      let decl = nameMatch[2]!.replace(/\s+/g, " ").trim()
      decl = decl.replace(/\bPRIMARY\s+KEY\b/gi, "").replace(/\s+/g, " ").trim()
      cols.set(nameMatch[1]!, decl)
    }
    out.set(table, cols)
  }
  return out
}

const DECLARED_COLUMNS = parseDeclaredColumns()

function reconcileColumns(db: Database): string[] {
  const warnings: string[] = []
  for (const [table, declared] of DECLARED_COLUMNS) {
    let rows: Array<Record<string, unknown>>
    try {
      rows = db.query(`PRAGMA table_info("${table}")`).all() as Array<Record<string, unknown>>
    } catch {
      continue
    }
    if (rows.length === 0) continue
    const live = new Set(rows.map((r) => String(r["name"])))
    for (const [col, decl] of declared) {
      if (live.has(col)) continue
      try {
        db.exec(`ALTER TABLE "${table}" ADD COLUMN "${col}" ${decl}`)
        live.add(col)
      } catch (error) {
        if (errorTextOf(error).toLowerCase().includes("duplicate column")) continue
        warnings.push(`reconcile ${table}.${col} failed: ${errorTextOf(error)}`)
      }
    }
  }
  return warnings
}

function runDataMigrations(db: Database, currentVersion: number): string[] {
  const applied: string[] = []
  const record = (name: string): void => {
    db.query("INSERT OR IGNORE INTO state_meta(key, value) VALUES (?, '1')").run(`data_migration:${name}`)
    applied.push(name)
  }
  // v32: no data migration; the declared shape lands via SCHEMA_SQL + reconcile.
  if (currentVersion < 32) record(DATA_MIGRATION_LADDER[0]!.name)
  if (currentVersion < 33) {
    try {
      db.exec(
        `UPDATE sessions SET model_config = json_set(COALESCE(model_config, '{}'), '$._delegate_from', parent_session_id)
         WHERE source = 'subagent' AND parent_session_id IS NOT NULL
           AND json_valid(COALESCE(model_config, '{}'))
           AND ${JSON_EXTRACT_MODEL_CONFIG("$._delegate_from")} IS NULL
           AND NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = sessions.parent_session_id AND p.source = 'subagent' AND p.end_reason = 'compression')`,
      )
    } catch (error) {
      const text = errorTextOf(error).toLowerCase()
      if (!text.includes("no such column") && !text.includes("no such table")) throw error
    }
    record(DATA_MIGRATION_LADDER[1]!.name)
  }
  if (currentVersion < 34) {
    try {
      db.exec(
        `UPDATE sessions SET model_config = json_set(COALESCE(model_config, '{}'), '$._chat_adopted', json('true'))
         WHERE handoff_state IN ('pending', 'running', 'completed', 'failed')
           AND created_source = 'subagent'
           AND NOT (COALESCE(end_reason, '') = 'compression' AND EXISTS (SELECT 1 FROM sessions c WHERE c.parent_session_id = sessions.id))
           AND json_valid(COALESCE(model_config, '{}'))
           AND COALESCE(${JSON_EXTRACT_MODEL_CONFIG("$._delegate_from")}, '') = ''
           AND ${JSON_EXTRACT_MODEL_CONFIG("$_chat_adopted")} IS NULL`,
      )
    } catch (error) {
      const text = errorTextOf(error).toLowerCase()
      if (!text.includes("no such column") && !text.includes("no such table")) throw error
    }
    record(DATA_MIGRATION_LADDER[2]!.name)
  }
  // v35: marker-only here; the first-segment rebind needs the segment walk the
  // full backend carries. Recorded so the ladder name is durable.
  if (currentVersion < 35) record(DATA_MIGRATION_LADDER[3]!.name)
  return applied
}

// ---------------------------------------------------------------------------
// Corruption recovery (P08)
// ---------------------------------------------------------------------------

const repairAttemptedPaths = new Set<string>()
const openHandles = new Map<string, HermesStateHandle>()

export function _resetHermesStateDbProcessState(): void {
  repairAttemptedPaths.clear()
  for (const handle of [...openHandles.values()]) {
    try {
      handle.close()
    } catch {
      // already closed
    }
  }
  openHandles.clear()
}

function dbFingerprint(path: string): string {
  const buf = readFileSync(path)
  const sample = Buffer.alloc(Math.min(buf.length, 131072))
  buf.copy(sample, 0, 0, Math.min(buf.length, 65536))
  if (buf.length > 65536) {
    const tailStart = Math.max(65536, buf.length - 65536)
    buf.copy(sample, 65536, tailStart, tailStart + Math.min(65536, buf.length - tailStart))
  }
  // Mask volatile header ranges (change counter 24-27, version-valid-for 92-95).
  for (const [from, to] of [[24, 28], [92, 96]] as const) {
    for (let i = from; i < Math.min(to, sample.length); i += 1) sample[i] = 0
  }
  const hash = createHash("sha256")
  hash.update(String(buf.length))
  hash.update(sample)
  return hash.digest("hex").slice(0, 32)
}

interface RepairLedger {
  fingerprint: string
  failures: number
}

function readRepairLedger(dbPath: string): RepairLedger | null {
  try {
    const raw = readFileSync(`${dbPath}.repair-attempts.json`, "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    if (typeof rec["fingerprint"] !== "string" || typeof rec["failures"] !== "number") return null
    return { fingerprint: rec["fingerprint"], failures: rec["failures"] }
  } catch {
    return null
  }
}

function writeRepairLedger(dbPath: string, ledger: RepairLedger): void {
  writeFileSync(`${dbPath}.repair-attempts.json`, JSON.stringify(ledger), "utf8")
}

function assertBackupSpace(dbPath: string): void {
  try {
    const stats = statfsSync(dirname(dbPath))
    const total = stats.bsize * stats.blocks
    const avail = stats.bsize * stats.bavail
    const required = REPAIR_BACKUP_MIN_FREE_BYTES + total * REPAIR_BACKUP_FREE_FRACTION
    if (avail < required) {
      throw new CorruptStoreError(
        `Refusing forensic backup of damaged store: only ${avail} bytes free, need ${Math.ceil(required)} (256MiB floor plus 2% of volume)`,
      )
    }
  } catch (error) {
    if (error instanceof CorruptStoreError) throw error
    // statfs unavailable on this platform: the copy itself is the bound.
  }
}

function forensicBackup(dbPath: string, fingerprint: string): string {
  const dest = `${dbPath}.forensic-${fingerprint.slice(0, 12)}.bak`
  if (!existsSync(dest)) {
    assertBackupSpace(dbPath)
    copyFileSync(dbPath, dest)
  }
  const dir = dirname(dbPath)
  const base = dbPath.split("/").pop() ?? "state.db"
  const backups = readdirSync(dir)
    .filter((name) => name.startsWith(`${base}.forensic-`) && name.endsWith(".bak"))
    .map((name) => ({ name: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  for (const extra of backups.slice(MAX_FORENSIC_BACKUPS)) {
    rmSync(extra.name, { force: true })
  }
  return dest
}

function moveAsideWithSidecars(dbPath: string): string {
  const stamp = `${Date.now()}-${randomBytes(4).toString("hex")}`
  const dest = `${dbPath}.quarantined-${stamp}`
  renameSync(dbPath, dest)
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const side = `${dbPath}${suffix}`
    if (existsSync(side)) renameSync(side, `${dest}${suffix}`)
  }
  return dest
}

function acquireRepairLock(dbPath: string): () => void {
  const lockPath = `${dbPath}.repair.lock`
  try {
    const fd = openSync(lockPath, "wx", 0o600)
    writeFileSync(fd, `${process.pid} ${Math.floor(Date.now() / 1000)}\n`, "utf8")
    closeSync(fd)
  } catch {
    let age = Number.POSITIVE_INFINITY
    try {
      age = (Date.now() - statSync(lockPath).mtimeMs) / 1000
    } catch {
      age = Number.POSITIVE_INFINITY
    }
    if (age < REPAIR_LOCK_TIMEOUT_S) {
      throw new StoreQuarantined(`state.db repair already in progress for ${dbPath}; refusing a concurrent repair`)
    }
    rmSync(lockPath, { force: true })
    const fd = openSync(lockPath, "wx", 0o600)
    closeSync(fd)
  }
  return () => {
    rmSync(lockPath, { force: true })
  }
}

function checkDbFile(path: string): void {
  if (!existsSync(path)) return
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) {
    throw new StoreQuarantined(`state.db path is a symlink; refusing to open ${path}`)
  }
  if (!stat.isFile()) {
    throw new StoreQuarantined(`state.db path is not a regular file: ${path}`)
  }
}

function isCorruptOpenError(error: unknown): boolean {
  const text = errorTextOf(error).toLowerCase()
  return CORRUPTION_MARKERS.some((m) => text.includes(m)) || text.includes("not a database")
}

/**
 * Quarantine-and-recreate recovery for a structurally damaged file. Bounded:
 * once per path per process, a 120s cross-process lock, and a persistent
 * attempt ledger capped at 3 failures per fingerprint.
 */
export function repairCorruptDbFile(dbPath: string): { quarantinedTo: string; backup: string; ledger: RepairLedger } {
  if (repairAttemptedPaths.has(dbPath)) {
    throw new StoreQuarantined(`state.db repair already attempted once in this process for ${dbPath}; refusing a repair loop`)
  }
  repairAttemptedPaths.add(dbPath)
  const release = acquireRepairLock(dbPath)
  try {
    const fingerprint = dbFingerprint(dbPath)
    const prior = readRepairLedger(dbPath)
    const failures = prior !== null && prior.fingerprint === fingerprint ? prior.failures : 0
    if (failures >= MAX_PERSISTENT_REPAIR_ATTEMPTS) {
      throw new CorruptStoreError(
        `state.db at ${dbPath} failed repair ${failures} times on the same damaged file; refusing further surgery. ` +
          "Free disk space, then recover manually with `hermes sessions recover --source <state.db> --inspect-only`.",
      )
    }
    const ledger: RepairLedger = { fingerprint, failures: failures + 1 }
    writeRepairLedger(dbPath, ledger)
    const backup = forensicBackup(dbPath, fingerprint)
    const quarantinedTo = moveAsideWithSidecars(dbPath)
    return { quarantinedTo, backup, ledger }
  } finally {
    release()
  }
}

// ---------------------------------------------------------------------------
// Handle (P02) and the write/read service surface (P11/P12/P14)
// ---------------------------------------------------------------------------

export interface HermesPersistenceOptions {
  now?: () => number
  /** Force a fresh (non-shared) handle. Tests use this for reopen cycles. */
  forceNew?: boolean
}

export interface SessionInput {
  id: string
  source: string
  createdSource?: string | null
  userId?: string | null
  sessionKey?: string | null
  chatId?: string | null
  chatType?: string | null
  threadId?: string | null
  displayName?: string | null
  model?: string | null
  modelConfig?: string | null
  systemPrompt?: string | null
  systemPromptHash?: string | null
  parentSessionId?: string | null
  startedAt?: number
  title?: string | null
  profileName?: string | null
  projectId?: string | null
}

export interface MessageInput {
  role: string
  content?: string | null
  toolCallId?: string | null
  toolCalls?: string | null
  toolName?: string | null
  timestamp?: number
  tokenCount?: number | null
  finishReason?: string | null
  reasoning?: string | null
  reasoningContent?: string | null
  reasoningDetails?: string | null
  codexReasoningItems?: string | null
  codexMessageItems?: string | null
  platformMessageId?: string | null
  observed?: number
  active?: number
  compacted?: number
  apiContent?: string | null
  displayKind?: string | null
  displayMetadata?: string | null
  displayIdentity?: string | null
  messageUid?: string | null
  absorbedMessageUids?: string | null
  toolCallUids?: string | null
  toolCallUid?: string | null
}

export interface SearchRow {
  id: number
  session_id: string
  role: string
  content: string | null
  snippet: string | null
  timestamp: number
  tool_name: string | null
  tool_calls: string | null
  source: string | null
  model: string | null
  session_started: number | null
  rank: number | null
}

export interface SearchQueryOptions {
  limit?: number
  offset?: number
  order?: "relevance" | "newest" | "oldest"
  sessionIds?: readonly string[]
  roleFilter?: readonly string[]
  sourceFilter?: readonly string[]
  excludeSources?: readonly string[]
  includeInactive?: boolean
  senderScope?: { source: string; userId: string; chatId: string; includeDms?: boolean } | null
  afterTs?: number | null
  beforeTs?: number | null
  idMin?: number | null
  idMax?: number | null
}

function asRecord(row: unknown): Record<string, unknown> {
  return row !== null && typeof row === "object" ? (row as Record<string, unknown>) : {}
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function escapeLike(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")
}

type SqlParam = string | number | null

function sqlParams(params: readonly unknown[]): SqlParam[] {
  return params.map((p) => (typeof p === "string" || typeof p === "number" || p === null ? (p as SqlParam) : String(p)))
}

export class HermesStateHandle {
  readonly scope: ProfileScope
  readonly dbPath: string
  readonly readOnly: boolean
  readonly journalMode: JournalMode
  readonly ftsAvailable: boolean
  readonly reconcileWarnings: string[]
  readonly appliedDataMigrations: string[]
  private readonly db: Database
  private readonly nowFn: () => number
  private closed = false
  private writerHeld = false
  private ftsDetached = false

  constructor(init: {
    scope: ProfileScope
    db: Database
    readOnly: boolean
    journalMode: JournalMode
    ftsAvailable: boolean
    reconcileWarnings: string[]
    appliedDataMigrations: string[]
    now?: () => number
  }) {
    this.scope = init.scope
    this.db = init.db
    this.dbPath = join(init.scope.profileDir, DB_FILENAME)
    this.readOnly = init.readOnly
    this.journalMode = init.journalMode
    this.ftsAvailable = init.ftsAvailable
    this.reconcileWarnings = init.reconcileWarnings
    this.appliedDataMigrations = init.appliedDataMigrations
    this.nowFn = init.now ?? (() => Date.now() / 1000)
  }

  now(): number {
    return this.nowFn()
  }

  requireOpen(): void {
    if (this.closed) throw new StoreUnavailable("hermes-state-db handle used after close")
  }

  requireWritable(): void {
    this.requireOpen()
    if (this.readOnly) throw new StoreUnavailable("hermes-state-db reader handle cannot write")
  }

  /** Single-writer mutex: bun:sqlite calls are synchronous, so the guard is a flag plus session.
   * Re-entrant attempts by the same handle nest by depth rather than deadlocking. */
  withWriterLock<T>(fn: () => T): T {
    this.requireWritable()
    if (this.writerHeld) return fn()
    this.writerHeld = true
    try {
      return fn()
    } finally {
      this.writerHeld = false
    }
  }

  inTransaction<T>(fn: () => T): T {
    this.requireWritable()
    return this.withWriterLock(() => {
      this.db.exec("BEGIN IMMEDIATE")
      try {
        const result = fn()
        this.db.exec("COMMIT")
        return result
      } catch (error) {
        try {
          this.db.exec("ROLLBACK")
        } catch {
          // transaction already rolled back by SQLite
        }
        throw error
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.db.close()
    } catch {
      // already closed by a sibling path
    }
    if (openHandles.get(this.scope.homeKey) === this) openHandles.delete(this.scope.homeKey)
  }

  // -- state_meta ------------------------------------------------------------
  metaGet(key: string): string | null {
    this.requireOpen()
    const row = this.db.query("SELECT value FROM state_meta WHERE key = ?").get(key) as Record<string, unknown> | null
    return row === null ? null : strOrNull(row["value"])
  }

  metaSet(key: string, value: string): void {
    this.requireWritable()
    this.db.query("INSERT INTO state_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value)
  }

  metaDelete(key: string): void {
    this.requireWritable()
    this.db.query("DELETE FROM state_meta WHERE key = ?").run(key)
  }

  schemaVersion(): number {
    this.requireOpen()
    const row = this.db.query("SELECT MAX(version) AS v FROM schema_version").get() as Record<string, unknown> | null
    return numOrNull(row?.["v"]) ?? 0
  }

  ftsStale(): boolean {
    return this.ftsDetached || this.metaGet(FTS_STALE_KEY) === "1"
  }

  ftsRebuildGap(): { highWater: number; progress: number } | null {
    const high = this.metaGet(FTS_REBUILD_HIGH_WATER_KEY)
    const progress = this.metaGet(FTS_REBUILD_PROGRESS_KEY)
    if (high === null) return null
    const highWater = Number(high)
    const prog = progress === null ? -1 : Number(progress)
    if (!Number.isFinite(highWater)) return null
    return { highWater, progress: Number.isFinite(prog) ? prog : -1 }
  }

  freelistRatio(): number | null {
    this.requireOpen()
    try {
      const pages = this.db.query("PRAGMA page_count").get() as Record<string, unknown> | null
      const free = this.db.query("PRAGMA freelist_count").get() as Record<string, unknown> | null
      const total = numOrNull(pages?.["page_count"] ?? Object.values(pages ?? {})[0])
      const freeCount = numOrNull(free?.["freelist_count"] ?? Object.values(free ?? {})[0])
      if (total === null || freeCount === null || total === 0) return null
      return freeCount / total
    } catch {
      return null
    }
  }

  vacuum(): void {
    this.requireWritable()
    this.db.exec("VACUUM")
  }

  checkpointWal(): void {
    this.requireOpen()
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    } catch {
      // DELETE-mode stores have no WAL to checkpoint.
    }
  }

  tableNames(): string[] {
    this.requireOpen()
    const rows = this.db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<Record<string, unknown>>
    return rows.map((r) => String(r["name"]))
  }

  baseTableCount(): number {
    return this.tableNames().filter((n) => (BASE_TABLES as readonly string[]).includes(n)).length
  }

  integrityCheck(): string[] {
    this.requireOpen()
    const rows = this.db.query("PRAGMA integrity_check").all() as Array<Record<string, unknown>>
    return rows.map((r) => String(Object.values(r)[0] ?? ""))
  }

  foreignKeyCheck(): string[] {
    this.requireOpen()
    const rows = this.db.query("PRAGMA foreign_key_check").all() as Array<Record<string, unknown>>
    return rows.map((r) => JSON.stringify(r))
  }

  // -- sessions ---------------------------------------------------------------
  ensureSession(input: SessionInput): Record<string, unknown> {
    this.requireWritable()
    const startedAt = input.startedAt ?? this.now()
    this.db
      .query(
        `INSERT INTO sessions(id, source, created_source, user_id, session_key, chat_id, chat_type, thread_id,
           display_name, model, model_config, system_prompt, system_prompt_hash, parent_session_id, started_at,
           title, profile_name, project_id, last_activity_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source = excluded.source,
           created_source = COALESCE(excluded.created_source, sessions.created_source),
           user_id = COALESCE(excluded.user_id, sessions.user_id),
           session_key = COALESCE(excluded.session_key, sessions.session_key),
           chat_id = COALESCE(excluded.chat_id, sessions.chat_id),
           chat_type = COALESCE(excluded.chat_type, sessions.chat_type),
           thread_id = COALESCE(excluded.thread_id, sessions.thread_id),
           display_name = COALESCE(excluded.display_name, sessions.display_name),
           model = COALESCE(excluded.model, sessions.model),
           model_config = COALESCE(excluded.model_config, sessions.model_config),
           parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
           title = COALESCE(excluded.title, sessions.title),
           profile_name = COALESCE(excluded.profile_name, sessions.profile_name),
           project_id = COALESCE(excluded.project_id, sessions.project_id),
           last_activity_at = COALESCE(excluded.last_activity_at, sessions.last_activity_at)`,
      )
      .run(
        input.id,
        input.source,
        input.createdSource ?? null,
        input.userId ?? null,
        input.sessionKey ?? null,
        input.chatId ?? null,
        input.chatType ?? null,
        input.threadId ?? null,
        input.displayName ?? null,
        input.model ?? null,
        input.modelConfig ?? null,
        input.systemPrompt ?? null,
        input.systemPromptHash ?? null,
        input.parentSessionId ?? null,
        startedAt,
        input.title ?? null,
        input.profileName ?? null,
        input.projectId ?? null,
        startedAt,
      )
    const row = this.getSessionRow(input.id)
    if (row === null) throw new StoreUnavailable(`session '${input.id}' could not be created`)
    return row
  }

  getSessionRow(id: string): Record<string, unknown> | null {
    this.requireOpen()
    const row = this.db.query("SELECT * FROM sessions WHERE id = ?").get(id)
    return row === null || row === undefined ? null : asRecord(row)
  }

  listSessions(opts: { limit?: number; excludeSources?: readonly string[] } = {}): Array<Record<string, unknown>> {
    this.requireOpen()
    const limit = Math.max(1, Math.floor(opts.limit ?? 50))
    const where: string[] = []
    const params: unknown[] = []
    if (opts.excludeSources !== undefined && opts.excludeSources.length > 0) {
      where.push(`COALESCE(source, '') NOT IN (${opts.excludeSources.map(() => "?").join(",")})`)
      params.push(...opts.excludeSources)
    }
    const sql = `SELECT * FROM sessions ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at DESC LIMIT ${limit}`
    return (this.db.query(sql).all(...sqlParams(params)) as unknown[]).map(asRecord)
  }

  lineageRoot(sessionId: string): { root: string; hasCompressionHop: boolean } {
    this.requireOpen()
    const visited = new Set<string>()
    let cur: string | null = sessionId
    let hasCompressionHop = false
    while (cur !== null && !visited.has(cur)) {
      visited.add(cur)
      const row = this.getSessionRow(cur)
      if (row === null) break
      if (row["end_reason"] === "compression") hasCompressionHop = true
      const parent = strOrNull(row["parent_session_id"])
      if (parent === null || parent === "") break
      cur = parent
    }
    return { root: cur ?? sessionId, hasCompressionHop }
  }

  lineageSessionIds(sessionId: string): string[] {
    this.requireOpen()
    const { root } = this.lineageRoot(sessionId)
    const ids = new Set<string>([root])
    let frontier = [root]
    while (frontier.length > 0) {
      const next: string[] = []
      for (const parent of frontier) {
        const rows = this.db.query("SELECT id FROM sessions WHERE parent_session_id = ?").all(parent) as Array<Record<string, unknown>>
        for (const row of rows) {
          const id = String(row["id"])
          if (!ids.has(id)) {
            ids.add(id)
            next.push(id)
          }
        }
      }
      frontier = next
    }
    // Also include ancestors of the requested id (it may sit below the root walk).
    let cur: string | null = sessionId
    const seen = new Set<string>()
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur)
      ids.add(cur)
      const row = this.getSessionRow(cur)
      cur = row === null ? null : strOrNull(row["parent_session_id"])
    }
    return [...ids]
  }

  setSessionPinned(sessionId: string, pinned: boolean): void {
    this.requireWritable()
    this.db.query("UPDATE sessions SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, sessionId)
  }

  closeSession(sessionId: string, endedAt: number, endReason: string): void {
    this.requireWritable()
    this.db.query("UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ?").run(endedAt, endReason, sessionId)
  }

  setSessionArchived(ids: readonly string[], archived: boolean, autoArchived = false): void {
    this.requireWritable()
    for (const id of ids) {
      this.db
        .query("UPDATE sessions SET archived = ?, auto_archived = ? WHERE id = ?")
        .run(archived ? 1 : 0, autoArchived ? 1 : 0, id)
    }
  }

  // -- transcript write path (P11) ---------------------------------------------
  appendTranscriptTurn(session: SessionInput, messages: readonly MessageInput[]): number[] {
    this.requireWritable()
    if (messages.length === 0) {
      this.ensureSession(session)
      return []
    }
    return this.inTransaction(() => {
      this.ensureSession(session)
      const insert = this.db.query(
        `INSERT INTO messages(session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp,
           token_count, finish_reason, reasoning, reasoning_content, reasoning_details, codex_reasoning_items,
           codex_message_items, platform_message_id, observed, active, compacted, api_content, display_kind,
           display_metadata, display_identity, message_uid, absorbed_message_uids, tool_call_uids, tool_call_uid)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const ids: number[] = []
      let toolCalls = 0
      for (const message of messages) {
        const uid = message.messageUid ?? randomBytes(16).toString("hex")
        const identity = message.displayIdentity ?? uid
        const result = insert.run(
          session.id,
          message.role,
          message.content ?? null,
          message.toolCallId ?? null,
          message.toolCalls ?? null,
          message.toolName ?? null,
          message.timestamp ?? this.now(),
          message.tokenCount ?? null,
          message.finishReason ?? null,
          message.reasoning ?? null,
          message.reasoningContent ?? null,
          message.reasoningDetails ?? null,
          message.codexReasoningItems ?? null,
          message.codexMessageItems ?? null,
          message.platformMessageId ?? null,
          message.observed ?? 0,
          message.active ?? 1,
          message.compacted ?? 0,
          message.apiContent ?? null,
          message.displayKind ?? null,
          message.displayMetadata ?? null,
          identity,
          uid,
          message.absorbedMessageUids ?? null,
          message.toolCallUids ?? null,
          message.toolCallUid ?? null,
        ) as unknown as { lastInsertRowid?: number | bigint }
        const rowid = result.lastInsertRowid
        ids.push(typeof rowid === "bigint" ? Number(rowid) : Number(rowid ?? ids.length + 1))
        if (message.role === "assistant" && message.toolCalls) toolCalls += 1
        if (message.role === "tool") toolCalls += 0
      }
      const turnLastActivity = messages.reduce(
        (acc, m) => Math.max(acc, m.timestamp ?? this.now()),
        Number.NEGATIVE_INFINITY,
      )
      this.db
        .query(
          `UPDATE sessions SET message_count = message_count + ?, tool_call_count = tool_call_count + ?,
             transcript_revision = transcript_revision + 1,
             last_activity_at = MAX(COALESCE(last_activity_at, ?), ?) WHERE id = ?`,
        )
        .run(messages.length, toolCalls, turnLastActivity, turnLastActivity, session.id)
      return ids
    })
  }

  getMessageRow(id: number): Record<string, unknown> | null {
    this.requireOpen()
    const row = this.db.query("SELECT * FROM messages WHERE id = ?").get(id)
    return row === null || row === undefined ? null : asRecord(row)
  }

  listMessages(
    sessionId: string,
    opts: { limit?: number; offset?: number; view?: "live" | "archived" | "rewound" | "all" } = {},
  ): Array<Record<string, unknown>> {
    this.requireOpen()
    const view = opts.view ?? "live"
    const predicate =
      view === "archived"
        ? "compacted = 1"
        : view === "rewound"
          ? "active = 0 AND compacted = 0"
          : view === "all"
            ? "1 = 1"
            : "(active = 1 OR compacted = 1)"
    const limit = Math.max(1, Math.floor(opts.limit ?? 1000))
    const offset = Math.max(0, Math.floor(opts.offset ?? 0))
    const rows = this.db
      .query(`SELECT * FROM messages WHERE session_id = ? AND ${predicate} ORDER BY timestamp, id LIMIT ${limit} OFFSET ${offset}`)
      .all(sessionId) as unknown[]
    return rows.map(asRecord)
  }

  messageContext(messageId: number): Array<{ role: string; content: string }> {
    this.requireOpen()
    const rows = this.db
      .query(
        `SELECT role, content FROM messages WHERE id IN (
           ?, (SELECT p.id FROM messages p JOIN messages t ON t.id = ? WHERE p.session_id = t.session_id AND (p.timestamp, p.id) < (t.timestamp, t.id) ORDER BY p.timestamp DESC, p.id DESC LIMIT 1),
           (SELECT n.id FROM messages n JOIN messages t ON t.id = ? WHERE n.session_id = t.session_id AND (n.timestamp, n.id) > (t.timestamp, t.id) ORDER BY n.timestamp, n.id LIMIT 1)
         ) ORDER BY timestamp, id`,
      )
      .all(messageId, messageId, messageId) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      role: String(r["role"] ?? ""),
      content: String(r["content"] ?? "").slice(0, 200),
    }))
  }

  pruneRewrite(sessionId: string, rewrites: readonly { messageId: number; content?: string | null; apiContent?: string | null }[]): void {
    this.requireWritable()
    this.inTransaction(() => {
      for (const rewrite of rewrites) {
        this.db
          .query("UPDATE messages SET content = COALESCE(?, content), api_content = COALESCE(?, api_content) WHERE id = ? AND session_id = ?")
          .run(rewrite.content ?? null, rewrite.apiContent ?? null, rewrite.messageId, sessionId)
      }
    })
  }

  // -- ledgers (P12) -------------------------------------------------------------
  recordToolAttempt(attempt: { requestRow: number; callUid: string; attemptUid: string }): void {
    this.requireWritable()
    this.db
      .query("INSERT OR IGNORE INTO tool_attempts(request_row, call_uid, attempt_uid) VALUES (?, ?, ?)")
      .run(attempt.requestRow, attempt.callUid, attempt.attemptUid)
  }

  recordModelUsage(usage: {
    sessionId: string
    model: string
    billingProvider?: string
    billingBaseUrl?: string
    billingMode?: string
    task?: string
    apiCallCount?: number
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    reasoningTokens?: number
    estimatedCostUsd?: number
    actualCostUsd?: number
    costStatus?: string | null
    costSource?: string | null
  }): void {
    this.requireWritable()
    const now = this.now()
    this.db
      .query(
        `INSERT INTO session_model_usage(session_id, model, billing_provider, billing_base_url, billing_mode, task,
           api_call_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
           estimated_cost_usd, actual_cost_usd, cost_status, cost_source, first_seen, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, model, billing_provider, billing_base_url, billing_mode, task) DO UPDATE SET
           api_call_count = api_call_count + excluded.api_call_count,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
           estimated_cost_usd = estimated_cost_usd + excluded.estimated_cost_usd,
           actual_cost_usd = actual_cost_usd + excluded.actual_cost_usd,
           cost_status = COALESCE(excluded.cost_status, session_model_usage.cost_status),
           cost_source = COALESCE(excluded.cost_source, session_model_usage.cost_source),
           last_seen = excluded.last_seen`,
      )
      .run(
        usage.sessionId,
        usage.model,
        usage.billingProvider ?? "",
        usage.billingBaseUrl ?? "",
        usage.billingMode ?? "",
        usage.task ?? "",
        usage.apiCallCount ?? 0,
        usage.inputTokens ?? 0,
        usage.outputTokens ?? 0,
        usage.cacheReadTokens ?? 0,
        usage.cacheWriteTokens ?? 0,
        usage.reasoningTokens ?? 0,
        usage.estimatedCostUsd ?? 0,
        usage.actualCostUsd ?? 0,
        usage.costStatus ?? null,
        usage.costSource ?? null,
        now,
        now,
      )
  }

  recordDelegation(delegation: {
    delegationId: string
    originSession: string
    originUiSessionId?: string
    parentSessionId?: string | null
    state: string
    dispatchedAt?: number
    completedAt?: number | null
    eventJson?: string | null
    resultJson?: string | null
    deliveryState?: string
    taskJson?: string | null
    originSessionId?: string
  }): void {
    this.requireWritable()
    const now = this.now()
    this.db
      .query(
        `INSERT INTO async_delegations(delegation_id, origin_session, origin_ui_session_id, parent_session_id, state,
           dispatched_at, completed_at, updated_at, event_json, result_json, delivery_state, task_json, origin_session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(delegation_id) DO UPDATE SET state = excluded.state, completed_at = excluded.completed_at,
           updated_at = excluded.updated_at, event_json = excluded.event_json, result_json = excluded.result_json,
           delivery_state = excluded.delivery_state, task_json = excluded.task_json`,
      )
      .run(
        delegation.delegationId,
        delegation.originSession,
        delegation.originUiSessionId ?? "",
        delegation.parentSessionId ?? null,
        delegation.state,
        delegation.dispatchedAt ?? now,
        delegation.completedAt ?? null,
        now,
        delegation.eventJson ?? null,
        delegation.resultJson ?? null,
        delegation.deliveryState ?? "pending",
        delegation.taskJson ?? null,
        delegation.originSessionId ?? delegation.originSession,
      )
  }

  recordWorkerExecution(execution: {
    executionId: string
    sessionId: string
    kind: string
    ownerEpoch: number
    generation: number
    status: string
    adoptionDigest: string
  }): void {
    this.requireWritable()
    this.db
      .query(
        `INSERT INTO worker_executions(execution_id, session_id, kind, owner_epoch, generation, status, adoption_digest)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(execution_id) DO UPDATE SET status = excluded.status, adoption_digest = excluded.adoption_digest`,
      )
      .run(
        execution.executionId,
        execution.sessionId,
        execution.kind,
        execution.ownerEpoch,
        execution.generation,
        execution.status,
        execution.adoptionDigest,
      )
  }

  recordWorkerReceipt(receipt: { executionId: string; sequence: number; payloadDigest: string; resultJson: string }): void {
    this.requireWritable()
    this.db
      .query(
        `INSERT INTO worker_receipts(execution_id, sequence, payload_digest, result_json) VALUES (?, ?, ?, ?)
         ON CONFLICT(execution_id, sequence) DO UPDATE SET payload_digest = excluded.payload_digest, result_json = excluded.result_json`,
      )
      .run(receipt.executionId, receipt.sequence, receipt.payloadDigest, receipt.resultJson)
    this.db
      .query("UPDATE worker_executions SET last_sequence = MAX(last_sequence, ?) WHERE execution_id = ?")
      .run(receipt.sequence, receipt.executionId)
  }

  pinResumableSubagent(record: {
    subagentId: string
    state: string
    pinned?: boolean
    stopCause?: string | null
    ownerPid?: number | null
    ownerStartedAt?: number | null
    recordJson: string
    expiresAt?: number | null
  }): void {
    this.requireWritable()
    const now = this.now()
    this.db
      .query(
        `INSERT INTO resumable_subagents(subagent_id, state, pinned, stop_cause, owner_pid, owner_started_at, record_json, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subagent_id) DO UPDATE SET state = excluded.state, pinned = excluded.pinned, stop_cause = excluded.stop_cause,
           owner_pid = excluded.owner_pid, owner_started_at = excluded.owner_started_at, record_json = excluded.record_json,
           updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
      )
      .run(
        record.subagentId,
        record.state,
        record.pinned ? 1 : 0,
        record.stopCause ?? null,
        record.ownerPid ?? null,
        record.ownerStartedAt ?? null,
        record.recordJson,
        now,
        now,
        record.expiresAt ?? null,
      )
  }

  getResumableSubagent(subagentId: string): Record<string, unknown> | null {
    this.requireOpen()
    const row = this.db.query("SELECT * FROM resumable_subagents WHERE subagent_id = ?").get(subagentId)
    return row === null || row === undefined ? null : asRecord(row)
  }

  setCompressionCooldown(sessionId: string, until: number | null, error: string | null): void {
    this.requireWritable()
    this.db
      .query("UPDATE sessions SET compression_failure_cooldown_until = ?, compression_failure_error = ? WHERE id = ?")
      .run(until, error, sessionId)
  }

  setResumableStopCause(subagentId: string, stopCause: string): void {
    this.requireWritable()
    this.db.query("UPDATE resumable_subagents SET stop_cause = ?, updated_at = ? WHERE subagent_id = ?").run(stopCause, this.now(), subagentId)
  }

  setGatewayRouting(entry: { scope?: string; sessionKey: string; entryJson: string }): void {
    this.requireWritable()
    this.db
      .query(
        `INSERT INTO gateway_routing(scope, session_key, entry_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(scope, session_key) DO UPDATE SET entry_json = excluded.entry_json, updated_at = excluded.updated_at`,
      )
      .run(entry.scope ?? "", entry.sessionKey, entry.entryJson, this.now())
  }

  getGatewayRouting(scope: string, sessionKey: string): Record<string, unknown> | null {
    this.requireOpen()
    const row = this.db.query("SELECT * FROM gateway_routing WHERE scope = ? AND session_key = ?").get(scope, sessionKey)
    return row === null || row === undefined ? null : asRecord(row)
  }

  // -- leases (used by hermes-retention) ----------------------------------------
  getCompressionLock(sessionId: string): { holder: string; acquiredAt: number; expiresAt: number } | null {
    this.requireOpen()
    const row = this.db.query("SELECT holder, acquired_at, expires_at FROM compression_locks WHERE session_id = ?").get(sessionId) as Record<string, unknown> | null
    if (row === null) return null
    return {
      holder: String(row["holder"] ?? ""),
      acquiredAt: Number(row["acquired_at"] ?? 0),
      expiresAt: Number(row["expires_at"] ?? 0),
    }
  }

  putCompressionLock(sessionId: string, holder: string, acquiredAt: number, expiresAt: number): void {
    this.requireWritable()
    this.db
      .query(
        `INSERT INTO compression_locks(session_id, holder, acquired_at, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET holder = excluded.holder, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at`,
      )
      .run(sessionId, holder, acquiredAt, expiresAt)
  }

  deleteCompressionLock(sessionId: string, holder: string): boolean {
    this.requireWritable()
    const result = this.db.query("DELETE FROM compression_locks WHERE session_id = ? AND holder = ?").run(sessionId, holder) as unknown as {
      changes?: number | bigint
    }
    return Number(result.changes ?? 0) > 0
  }

  getTurnLease(conversationId: string): { holder: string; acquiredAt: number; expiresAt: number } | null {
    this.requireOpen()
    const row = this.db.query("SELECT holder, acquired_at, expires_at FROM session_turn_leases WHERE conversation_id = ?").get(conversationId) as Record<string, unknown> | null
    if (row === null) return null
    return {
      holder: String(row["holder"] ?? ""),
      acquiredAt: Number(row["acquired_at"] ?? 0),
      expiresAt: Number(row["expires_at"] ?? 0),
    }
  }

  putTurnLease(conversationId: string, holder: string, acquiredAt: number, expiresAt: number): void {
    this.requireWritable()
    this.db
      .query(
        `INSERT INTO session_turn_leases(conversation_id, holder, acquired_at, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET holder = excluded.holder, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at`,
      )
      .run(conversationId, holder, acquiredAt, expiresAt)
  }

  deleteTurnLease(conversationId: string, holder: string): boolean {
    this.requireWritable()
    const result = this.db.query("DELETE FROM session_turn_leases WHERE conversation_id = ? AND holder = ?").run(conversationId, holder) as unknown as {
      changes?: number | bigint
    }
    return Number(result.changes ?? 0) > 0
  }

  expireLeases(nowSec: number): { compression: number; turn: number } {
    this.requireWritable()
    const c = this.db.query("DELETE FROM compression_locks WHERE expires_at <= ?").run(nowSec) as unknown as { changes?: number | bigint }
    const t = this.db.query("DELETE FROM session_turn_leases WHERE expires_at <= ?").run(nowSec) as unknown as { changes?: number | bigint }
    return { compression: Number(c.changes ?? 0), turn: Number(t.changes ?? 0) }
  }

  sessionCooldownUntil(sessionId: string): number | null {
    const row = this.getSessionRow(sessionId)
    return row === null ? null : numOrNull(row["compression_failure_cooldown_until"])
  }

  // -- session deletion (guard-aware) --------------------------------------------
  deleteSessions(ids: readonly string[]): string[] {
    this.requireWritable()
    const unique = [...new Set(ids.filter((id) => id.length > 0))]
    if (unique.length === 0) return []
    return this.inTransaction(() => {
      const deleted: string[] = []
      for (const id of unique) {
        // Retire runtime-ledger rows first so the downgrade guard never fires
        // on this build's own legitimate deletes (mirrors the DDL comment).
        this.db.query("DELETE FROM session_admissions WHERE target_session_id = ?").run(id)
        this.db.query("DELETE FROM worker_receipts WHERE execution_id IN (SELECT execution_id FROM worker_executions WHERE session_id = ?)").run(id)
        this.db.query("DELETE FROM worker_executions WHERE session_id = ?").run(id)
        this.db.query("DELETE FROM tool_attempts WHERE request_row IN (SELECT id FROM messages WHERE session_id = ?)").run(id)
        this.db.query("DELETE FROM messages WHERE session_id = ?").run(id)
        const result = this.db.query("DELETE FROM sessions WHERE id = ?").run(id) as unknown as { changes?: number | bigint }
        if (Number(result.changes ?? 0) > 0) deleted.push(id)
      }
      return deleted
    })
  }

  referencedSpilloverNames(candidateNames: readonly string[]): Set<string> {
    this.requireOpen()
    const referenced = new Set<string>()
    for (const name of candidateNames) {
      const pattern = `%${escapeLike(name)}%`
      const row = this.db
        .query(
          "SELECT 1 AS hit FROM messages WHERE content LIKE ? ESCAPE '\\' OR tool_calls LIKE ? ESCAPE '\\' OR api_content LIKE ? ESCAPE '\\' LIMIT 1",
        )
        .get(pattern, pattern, pattern)
      if (row !== null && row !== undefined) referenced.add(name)
    }
    return referenced
  }

  // -- search primitives (episodic search routes over these) ----------------------
  private searchWhere(opts: SearchQueryOptions): { clauses: string[]; params: unknown[] } {
    const clauses: string[] = ["COALESCE(m.display_kind, '') <> 'hidden'"]
    const params: unknown[] = []
    if (!opts.includeInactive) clauses.push("(m.active = 1 OR m.compacted = 1)")
    if (opts.sessionIds !== undefined) {
      clauses.push(`m.session_id IN (${opts.sessionIds.map(() => "?").join(",") || "NULL"})`)
      params.push(...opts.sessionIds)
    }
    if (opts.roleFilter !== undefined && opts.roleFilter.length > 0) {
      clauses.push(`m.role IN (${opts.roleFilter.map(() => "?").join(",")})`)
      params.push(...opts.roleFilter)
    }
    if (opts.sourceFilter !== undefined) {
      clauses.push(`s.source IN (${opts.sourceFilter.map(() => "?").join(",") || "NULL"})`)
      params.push(...opts.sourceFilter)
    }
    if (opts.excludeSources !== undefined && opts.excludeSources.length > 0) {
      clauses.push(`s.source NOT IN (${opts.excludeSources.map(() => "?").join(",")})`)
      params.push(...opts.excludeSources)
    }
    if (opts.afterTs !== null && opts.afterTs !== undefined) {
      clauses.push("s.started_at >= ?")
      params.push(opts.afterTs)
    }
    if (opts.beforeTs !== null && opts.beforeTs !== undefined) {
      clauses.push("s.started_at < ?")
      params.push(opts.beforeTs)
    }
    if (opts.idMin !== null && opts.idMin !== undefined) {
      clauses.push("m.id >= ?")
      params.push(opts.idMin)
    }
    if (opts.idMax !== null && opts.idMax !== undefined) {
      clauses.push("m.id <= ?")
      params.push(opts.idMax)
    }
    if (opts.senderScope) {
      const scope = opts.senderScope
      clauses.push("(s.source = ? AND s.user_id = ? AND (s.chat_id = ? OR (? = 1 AND s.chat_type = 'dm')))")
      params.push(scope.source, scope.userId, scope.chatId, scope.includeDms ? 1 : 0)
    }
    return { clauses, params }
  }

  private orderSql(order: SearchQueryOptions["order"], table: string | null): string {
    if (order === "newest") return "ORDER BY m.timestamp DESC, m.id DESC"
    if (order === "oldest") return "ORDER BY m.timestamp ASC, m.id ASC"
    return table !== null ? "ORDER BY rank" : "ORDER BY m.timestamp DESC, m.id DESC"
  }

  private mapSearchRows(rows: Array<Record<string, unknown>>): SearchRow[] {
    return rows.map((r) => ({
      id: Number(r["id"] ?? 0),
      session_id: String(r["session_id"] ?? ""),
      role: String(r["role"] ?? ""),
      content: strOrNull(r["content"]),
      snippet: strOrNull(r["snippet"]),
      timestamp: Number(r["timestamp"] ?? 0),
      tool_name: strOrNull(r["tool_name"]),
      tool_calls: strOrNull(r["tool_calls"]),
      source: strOrNull(r["source"]),
      model: strOrNull(r["model"]),
      session_started: numOrNull(r["session_started"]),
      rank: numOrNull(r["rank"]),
    }))
  }

  ftsSearch(table: "messages_fts" | "messages_fts_trigram", matchQuery: string, opts: SearchQueryOptions = {}): SearchRow[] {
    this.requireOpen()
    if (!this.tableNames().includes(table)) {
      throw new SearchIndexCorrupt(`FTS table ${table} is absent; failing open to LIKE`)
    }
    if (!this.ftsAvailable || this.ftsDetached) {
      throw new SearchIndexCorrupt(`FTS index ${table} is detached or unavailable; failing open to LIKE`)
    }
    const { clauses, params } = this.searchWhere(opts)
    clauses.push(`${table} MATCH ?`)
    const limit = Math.max(1, Math.floor(opts.limit ?? 50))
    const offset = Math.max(0, Math.floor(opts.offset ?? 0))
    const sql = `
      SELECT m.id, m.session_id, m.role, m.content,
             snippet(${table}, 0, '>>>', '<<<', '...', 16) AS snippet,
             m.timestamp, m.tool_name, m.tool_calls, s.source, s.model, s.started_at AS session_started, rank
      FROM ${table} JOIN messages m ON m.id = ${table}.rowid
      JOIN sessions s ON s.id = m.session_id
      WHERE ${clauses.join(" AND ")}
      ${this.orderSql(opts.order, table)}
      LIMIT ${limit} OFFSET ${offset}`
    try {
      const rows = this.db.query(sql).all(...sqlParams([...params, matchQuery])) as Array<Record<string, unknown>>
      return this.mapSearchRows(rows)
    } catch (error) {
      const bucket = classifyStorageError(error)
      if (bucket === "fts_index" || bucket === "corrupt") {
        throw new SearchIndexCorrupt(errorTextOf(error))
      }
      throw error
    }
  }

  likeSearch(terms: readonly string[], opts: SearchQueryOptions = {}): SearchRow[] {
    this.requireOpen()
    const clean = terms.map((t) => t.trim()).filter((t) => t.length > 0)
    if (clean.length === 0) return []
    const { clauses, params } = this.searchWhere(opts)
    const termClauses: string[] = []
    const termParams: unknown[] = []
    for (const term of clean) {
      const pattern = `%${escapeLike(term)}%`
      termClauses.push("(m.content LIKE ? ESCAPE '\\' OR m.tool_name LIKE ? ESCAPE '\\' OR m.tool_calls LIKE ? ESCAPE '\\')")
      termParams.push(pattern, pattern, pattern)
    }
    clauses.push(`(${termClauses.join(" OR ")})`)
    const limit = Math.max(1, Math.floor(opts.limit ?? 50))
    const offset = Math.max(0, Math.floor(opts.offset ?? 0))
    const sql = `
      SELECT m.id, m.session_id, m.role, m.content, NULL AS snippet,
             m.timestamp, m.tool_name, m.tool_calls, s.source, s.model, s.started_at AS session_started, NULL AS rank
      FROM messages m JOIN sessions s ON s.id = m.session_id
      WHERE ${clauses.join(" AND ")}
      ${this.orderSql(opts.order, null)}
      LIMIT ${limit} OFFSET ${offset}`
    const rows = this.db.query(sql).all(...sqlParams([...params, ...termParams])) as Array<Record<string, unknown>>
    return this.mapSearchRows(rows)
  }

  titleSearch(term: string, limit = 10): Array<Record<string, unknown>> {
    this.requireOpen()
    const pattern = `%${escapeLike(term)}%`
    return (
      this.db
        .query("SELECT * FROM sessions WHERE title LIKE ? ESCAPE '\\' ORDER BY started_at DESC LIMIT ?")
        .all(pattern, Math.max(1, Math.floor(limit))) as unknown[]
    ).map(asRecord)
  }

  detachFtsIndexes(): void {
    this.requireWritable()
    for (const trigger of [
      "messages_fts_insert",
      "messages_fts_delete",
      "messages_fts_update",
      "messages_fts_trigram_insert",
      "messages_fts_trigram_delete",
      "messages_fts_trigram_update",
    ]) {
      this.db.exec(`DROP TRIGGER IF EXISTS ${trigger}`)
    }
    this.db.exec("DROP TABLE IF EXISTS messages_fts")
    this.db.exec("DROP TABLE IF EXISTS messages_fts_trigram")
    this.ftsDetached = true
    this.metaSet(FTS_STALE_KEY, "1")
  }

  rebuildFtsIndexes(): void {
    this.requireWritable()
    if (!this.ftsAvailable) throw new SearchIndexCorrupt("FTS5 unavailable in this SQLite build; cannot rebuild indexes")
    this.metaDelete(FTS_REBUILD_HIGH_WATER_KEY)
    this.metaDelete(FTS_REBUILD_PROGRESS_KEY)
    this.db.exec(FTS_SQL)
    this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')")
    this.db.exec("INSERT INTO messages_fts_trigram(messages_fts_trigram) VALUES ('rebuild')")
    this.ftsDetached = false
    this.metaDelete(FTS_STALE_KEY)
    this.metaSet(FTS_STORAGE_VERSION_KEY, String(FTS_STORAGE_VERSION))
  }
}

// ---------------------------------------------------------------------------
// Assembly door (P02)
// ---------------------------------------------------------------------------

export function storeLocation(scope: ProfileScope): string {
  return join(scope.profileDir, DB_FILENAME)
}

export interface StorageHealth {
  exists: boolean
  state: "absent" | "ok" | "corrupt" | "fts_stale" | "unavailable"
  dbPath: string
  schemaVersion: number | null
  ftsStale: boolean
  integrity: string[] | null
  error: string | null
}

export function storageHealth(scope: ProfileScope): StorageHealth {
  const dbPath = storeLocation(scope)
  if (!existsSync(dbPath)) {
    return { exists: false, state: "absent", dbPath, schemaVersion: null, ftsStale: false, integrity: null, error: null }
  }
  let db: Database | null = null
  try {
    checkDbFile(dbPath)
    db = new Database(dbPath, { readonly: true })
    const integrity = (() => {
      const rows = db!.query("PRAGMA integrity_check").all() as Array<Record<string, unknown>>
      return rows.map((r) => String(Object.values(r)[0] ?? ""))
    })()
    const versionRow = db.query("SELECT MAX(version) AS v FROM schema_version").get() as Record<string, unknown> | null
    const staleRow = db.query("SELECT value FROM state_meta WHERE key = ?").get(FTS_STALE_KEY) as Record<string, unknown> | null
    const ok = integrity.length === 1 && integrity[0] === "ok"
    const ftsStale = staleRow !== null && staleRow["value"] === "1"
    return {
      exists: true,
      state: ftsStale ? "fts_stale" : ok ? "ok" : "corrupt",
      dbPath,
      schemaVersion: numOrNull(versionRow?.["v"]),
      ftsStale,
      integrity,
      error: null,
    }
  } catch (error) {
    return {
      exists: true,
      state: isCorruptOpenError(error) ? "corrupt" : "unavailable",
      dbPath,
      schemaVersion: null,
      ftsStale: false,
      integrity: null,
      error: errorTextOf(error),
    }
  } finally {
    db?.close()
  }
}

function initWritableSchema(db: Database, ftsAvailable: boolean): { warnings: string[]; applied: string[] } {
  db.exec(SCHEMA_SQL)
  const warnings = reconcileColumns(db)
  db.exec(DEFERRED_SQL)
  const versionRow = db.query("SELECT MAX(version) AS v FROM schema_version").get() as Record<string, unknown> | null
  const currentVersion = numOrNull(versionRow?.["v"]) ?? 0
  const applied = runDataMigrations(db, currentVersion)
  // Heal a pre-existing NULL message_uid backlog in bounded form via trigger on next insert;
  // existing rows get uids here (small stores; the full backend chunks this per open).
  try {
    db.exec("UPDATE messages SET message_uid = lower(hex(randomblob(16))) WHERE message_uid IS NULL")
  } catch {
    // messages table predates the column in a way reconcile could not heal; uids mint on insert.
  }
  if (ftsAvailable) {
    const stale = db.query("SELECT value FROM state_meta WHERE key = ?").get(FTS_STALE_KEY) as Record<string, unknown> | null
    if (stale !== null && stale["value"] === "1") {
      db.exec("DROP TABLE IF EXISTS messages_fts")
      db.exec("DROP TABLE IF EXISTS messages_fts_trigram")
      db.exec(FTS_SQL)
      db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')")
      db.exec("INSERT INTO messages_fts_trigram(messages_fts_trigram) VALUES ('rebuild')")
      db.query("DELETE FROM state_meta WHERE key IN (?, ?, ?)").run(FTS_STALE_KEY, FTS_REBUILD_HIGH_WATER_KEY, FTS_REBUILD_PROGRESS_KEY)
    } else {
      db.exec(FTS_SQL)
    }
    db.query("INSERT INTO state_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      FTS_STORAGE_VERSION_KEY,
      String(FTS_STORAGE_VERSION),
    )
  }
  if (ftsAvailable) {
    db.query("UPDATE schema_version SET version = ?").run(SCHEMA_VERSION)
  }
  return { warnings, applied }
}

function openWritable(scope: ProfileScope, opts: HermesPersistenceOptions): HermesStateHandle {
  const dbPath = storeLocation(scope)
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  checkDbFile(dbPath)
  let db = new Database(dbPath, { create: true })
  try {
    db.exec("PRAGMA foreign_keys=ON")
    db.exec("PRAGMA busy_timeout=5000")
    const mode = applyWalWithFallback(db)
    const ftsAvailable = probeFts5(db)
    const { warnings, applied } = initWritableSchema(db, ftsAvailable)
    if (ftsAvailable && db.query("SELECT MAX(version) AS v FROM schema_version").get() === null) {
      // unreachable guard kept for type narrowing; schema_version row seeded by DDL
    }
    return new HermesStateHandle({
      scope,
      db,
      readOnly: false,
      journalMode: mode,
      ftsAvailable,
      reconcileWarnings: warnings,
      appliedDataMigrations: applied,
      now: opts.now,
    })
  } catch (error) {
    try {
      db.close()
    } catch {
      // already closed
    }
    if (!isCorruptOpenError(error)) throw error
    repairCorruptDbFile(dbPath)
    db = new Database(dbPath, { create: true })
    db.exec("PRAGMA foreign_keys=ON")
    db.exec("PRAGMA busy_timeout=5000")
    const mode = applyWalWithFallback(db)
    const ftsAvailable = probeFts5(db)
    const { warnings, applied } = initWritableSchema(db, ftsAvailable)
    return new HermesStateHandle({
      scope,
      db,
      readOnly: false,
      journalMode: mode,
      ftsAvailable,
      reconcileWarnings: warnings,
      appliedDataMigrations: applied,
      now: opts.now,
    })
  }
}

/** Process-shared writable handle for one profile scope (P02). */
export function openHermesPersistence(scope: ProfileScope, opts: HermesPersistenceOptions = {}): HermesStateHandle {
  if (!opts.forceNew) {
    const existing = openHandles.get(scope.homeKey)
    if (existing !== undefined) return existing
  }
  const handle = openWritable(scope, opts)
  if (!opts.forceNew) openHandles.set(scope.homeKey, handle)
  return handle
}

/**
 * Owned read-only handle: never creates, migrates, or repairs. Refuses
 * cleanly (StoreUnavailable) when the database file is absent.
 */
export function openHermesPersistenceReader(scope: ProfileScope, opts: HermesPersistenceOptions = {}): HermesStateHandle {
  const dbPath = storeLocation(scope)
  if (!existsSync(dbPath)) {
    throw new StoreUnavailable(`state.db absent at ${dbPath}; a reader handle never creates it`)
  }
  checkDbFile(dbPath)
  const db = new Database(dbPath, { readonly: true })
  try {
    db.exec("PRAGMA busy_timeout=5000")
    const ftsAvailable = probeFts5ReadOnly(db)
    return new HermesStateHandle({
      scope,
      db,
      readOnly: true,
      journalMode: "delete",
      ftsAvailable,
      reconcileWarnings: [],
      appliedDataMigrations: [],
      now: opts.now,
    })
  } catch (error) {
    try {
      db.close()
    } catch {
      // already closed
    }
    throw error
  }
}

function probeFts5ReadOnly(db: Database): boolean {
  try {
    db.query("SELECT name FROM sqlite_master WHERE name = 'messages_fts'").get()
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Physical admin (P14)
// ---------------------------------------------------------------------------

export interface StoreAdminHandle {
  scope: ProfileScope
  backup(destPath: string): { destPath: string; bytes: number }
  doctor(): { integrity: string[]; foreignKeyViolations: string[]; schemaVersion: number }
  reconcile(): { warnings: string[] }
  freelistRatio(): number | null
}

export function openStoreAdmin(
  scope: ProfileScope,
  opts: { adminCapabilityPresent?: boolean; now?: () => number } = {},
): StoreAdminHandle {
  if (opts.adminCapabilityPresent === false) {
    throw new AdminUnsupported("physical_admin")
  }
  mkdirSync(scope.profileDir, { recursive: true, mode: 0o700 })
  const handle = openHermesPersistence(scope, { now: opts.now })
  return {
    scope,
    backup(destPath: string) {
      handle.requireWritable()
      handle.checkpointWal()
      mkdirSync(dirname(destPath), { recursive: true })
      copyFileSync(handle.dbPath, destPath)
      return { destPath, bytes: statSync(destPath).size }
    },
    doctor() {
      return {
        integrity: handle.integrityCheck(),
        foreignKeyViolations: handle.foreignKeyCheck(),
        schemaVersion: handle.schemaVersion(),
      }
    },
    reconcile() {
      // Re-running the declarative schema path over the live handle.
      handle.requireWritable()
      const warnings = reconcileColumns(
        (handle as unknown as { db: Database }).db,
      )
      return { warnings: [...handle.reconcileWarnings, ...warnings] }
    },
    freelistRatio() {
      return handle.freelistRatio()
    },
  }
}

export function openProfileRepair(
  scope: ProfileScope,
  opts: { adminCapabilityPresent?: boolean; now?: () => number } = {},
): StoreAdminHandle {
  if (opts.adminCapabilityPresent === false) {
    throw new AdminUnsupported("profile_repair")
  }
  return openStoreAdmin(scope, { adminCapabilityPresent: true, now: opts.now })
}

export function backupHermesStore(scope: ProfileScope, destPath: string, opts: { now?: () => number } = {}): { destPath: string; bytes: number } {
  return openStoreAdmin(scope, { now: opts.now }).backup(destPath)
}

export function doctorHermesStore(scope: ProfileScope): { integrity: string[]; foreignKeyViolations: string[]; schemaVersion: number } {
  return openStoreAdmin(scope).doctor()
}

// ---------------------------------------------------------------------------
// Session rescue diversion (P08)
// ---------------------------------------------------------------------------

export function sessionRescueDivert(
  sessionsDir: string,
  sessionId: string,
  messages: readonly MessageInput[],
  opts: { now?: () => number } = {},
): string {
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
  const dest = join(sessionsDir, `${sessionId}.jsonl`)
  const lines = messages.map((m) =>
    JSON.stringify({
      role: m.role,
      content: m.content ?? null,
      timestamp: m.timestamp ?? (opts.now !== undefined ? opts.now() : Date.now() / 1000),
      message_uid: m.messageUid ?? null,
    }),
  )
  writeFileSync(dest, `${lines.join("\n")}${lines.length > 0 ? "\n" : ""}`, { encoding: "utf8", mode: 0o600 })
  return dest
}

// ---------------------------------------------------------------------------
// Deprecation shim (P10)
// ---------------------------------------------------------------------------

let shimWarned = false

export function warnHermesStateDeprecationOnce(): void {
  if (shimWarned) return
  shimWarned = true
  const proc = (globalThis as { process?: { emitWarning?: (warning: string, type?: string) => void } }).process
  proc?.emitWarning?.(
    `hermes_state is deprecated; use hermes-state-db (openHermesPersistence / openHermesPersistenceReader) instead. Removed in ${REMOVAL_RELEASE}.`,
    "DeprecationWarning",
  )
}

export function hermesStateShim(): Record<string, unknown> {
  warnHermesStateDeprecationOnce()
  return {
    openHermesPersistence,
    openHermesPersistenceReader,
    openStoreAdmin,
    openProfileRepair,
    storeLocation,
    storageHealth,
    classifyStorageError,
    storageUserCopy,
    applyWalWithFallback,
    resolvedMaxResumeMessages,
    resolvedMaxExportMessages,
    sessionRescueDivert,
    CorruptStoreError,
    StoreQuarantined,
    SearchIndexCorrupt,
    DeletedWalGeneration,
    StoreReplaced: StoreReplaced,
    CompressionInProgress,
    CompressionClosed,
    CompressionBusy,
    CompressionPublishRefused,
    TurnLeaseLost,
    ExportTooLarge,
    SCHEMA_VERSION,
    FTS_STORAGE_VERSION,
    SessionDB: openHermesPersistence,
    StateDbCorruptError: StoreQuarantined,
    StateDbReplacedError: StoreReplaced,
    SessionCompressionInProgressError: CompressionInProgress,
    DeletedWalGenerationError: DeletedWalGeneration,
    SessionExportTooLargeError: ExportTooLarge,
  }
}

// ---------------------------------------------------------------------------
// MicroFeature (P02 door as a feature)
// ---------------------------------------------------------------------------

export interface HermesStateDbFeatureDeps {
  adminCapabilityPresent?: boolean
  now?: () => number
}

export function parseHermesStateDbConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesStateDbFeature(deps: HermesStateDbFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-state-db",
    apiVersion: 1,
    provides: ["hermes-state-db"],
    configSchema: { parse: parseHermesStateDbConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const defaultScope = (): ProfileScope => makeProfileScope(join(ctx.paths?.dataDir ?? "", "hermes"), "default")
      const service = {
        open: (scope: ProfileScope) => openHermesPersistence(scope, { now: deps.now }),
        openReader: (scope: ProfileScope) => openHermesPersistenceReader(scope, { now: deps.now }),
        openAdmin: (scope: ProfileScope) => openStoreAdmin(scope, { adminCapabilityPresent: deps.adminCapabilityPresent, now: deps.now }),
        openProfileRepair: (scope: ProfileScope) =>
          openProfileRepair(scope, { adminCapabilityPresent: deps.adminCapabilityPresent, now: deps.now }),
        location: (scope: ProfileScope) => storeLocation(scope),
        health: (scope: ProfileScope) => storageHealth(scope),
        defaultScope,
        classify: (cause: unknown) => classifyStorageError(cause),
        userCopy: (cause: unknown) => storageUserCopy(cause),
        shim: () => hermesStateShim(),
        schemaVersion: SCHEMA_VERSION,
        ftsStorageVersion: FTS_STORAGE_VERSION,
      }
      ctx.services.set("hermes-state-db", service)
      ctx.log("hermes-state-db ready", {})
      return {}
    },
  })
}
