import { RECEIPT_DDL, RECEIPT_KEY_FORMAT } from "./receipt-schema"
import { PROVENANCE_MIGRATION } from "./provenance-record"

export class GatewaySchemaVersionError extends Error {
  readonly code = "gateway_schema_too_new"
  /**
   * Both versions, carried across the store worker so a caller names them without reading the message. An extension's
   * own schema names the extension, so its migration counts are never read as the gateway's (`errors.ts`
   * `gatewaySchemaRefusal`).
   */
  readonly details: { readonly found: number; readonly supported: number; readonly extension?: string }
  constructor(found: number, supported: number, extension?: string) {
    super(
      `${extension === undefined ? "Gateway" : `Extension ${extension}`} schema ${found} is newer than this binary's supported version ${supported}.`,
    )
    this.details = extension === undefined ? { found, supported } : { found, supported, extension }
  }
}

/** Every `deliveries` column as of v14, in table order: the v15 rebuild copies exactly these. */
const DELIVERY_COLUMNS = [
  "delivery_id",
  "target_durable_id",
  "seq",
  "sender",
  "sender_turn",
  "envelope",
  "body",
  "bytes",
  "mode_requested",
  "mode_effective",
  "expected_turn_id",
  "state",
  "reason",
  "admitted_by",
  "claimed_at",
  "attempt",
  "admission_kind",
  "turn_epoch",
  "root_id",
  "hop",
  "created_at",
  "updated_at",
  "expires_at",
  "binding_id",
  "binding_revision",
  "actor_user_id",
  "wait_kind",
  "ledger_id",
  "verbatim_text",
  "verbatim_display_text",
].join(", ")

/** The columns v17 adds to `thread_creations` (#15221 row 25): the devices of both ends and the opener it was handed from. */
export const LEDGER_COLUMNS = ["creator_device", "created_device", "handed_over_from"] as const

/** The columns v20 adds (#15871), as `[table, column]`: a follow-up's promised turn id and each session's issued one. */
export const TURN_RESERVATION_COLUMNS = [
  ["deliveries", "reserved_turn_epoch"],
  ["session_meta", "turn_epoch_issued"],
] as const

/** The v23 promised-turn indexes (#18164), named so a fixture rewinding past v20 drops them before the column. */
export const RESERVED_TURN_INDEXES = ["deliveries_reserved_turn", "deliveries_open_reserved_turn"] as const

const RESERVED_TURN_DDL = [
  "CREATE INDEX IF NOT EXISTS deliveries_reserved_turn ON deliveries (target_durable_id, reserved_turn_epoch) WHERE reserved_turn_epoch IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS deliveries_open_reserved_turn ON deliveries (target_durable_id, reserved_turn_epoch, state) WHERE state IN ('queued', 'admitting', 'admitted') AND reserved_turn_epoch IS NOT NULL",
] as const

export const GATEWAY_MIGRATIONS: readonly (readonly string[])[] = [
  [
    `CREATE TABLE deliveries (
      delivery_id TEXT PRIMARY KEY,
      target_durable_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      sender TEXT NOT NULL,
      sender_turn TEXT,
      envelope TEXT NOT NULL,
      body TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      mode_requested TEXT NOT NULL CHECK (mode_requested IN ('auto', 'steer', 'follow_up')),
      mode_effective TEXT CHECK (mode_effective IS NULL OR mode_effective IN ('steer', 'follow_up')),
      expected_turn_id INTEGER,
      state TEXT NOT NULL CHECK (state IN ('queued', 'admitting', 'admitted', 'applied', 'refused', 'uncertain')),
      reason TEXT,
      admitted_by TEXT,
      claimed_at INTEGER,
      attempt INTEGER NOT NULL DEFAULT 0,
      admission_kind TEXT,
      turn_epoch INTEGER,
      root_id TEXT NOT NULL,
      hop INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      binding_id TEXT,
      binding_revision INTEGER,
      UNIQUE (target_durable_id, seq)
    )`,
    "CREATE INDEX deliveries_target_state_seq ON deliveries (target_durable_id, state, seq)",
    "CREATE INDEX deliveries_root ON deliveries (root_id)",
    "CREATE INDEX deliveries_sender_turn ON deliveries (sender, sender_turn)",
    ...RECEIPT_DDL,
    `CREATE TABLE causal_roots (
      root_id TEXT PRIMARY KEY,
      origin_principal TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE causal_edges (
      root_id TEXT NOT NULL,
      from_durable_id TEXT NOT NULL,
      to_durable_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (root_id, from_durable_id, to_durable_id)
    )`,
    `CREATE TABLE rate_buckets (
      sender TEXT NOT NULL,
      target_durable_id TEXT NOT NULL,
      tokens REAL NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (sender, target_durable_id)
    )`,
    `CREATE TABLE session_meta (
      durable_id TEXT PRIMARY KEY,
      next_seq INTEGER NOT NULL,
      applied_seq INTEGER NOT NULL DEFAULT 0
    )`,
    // `seq` is the rowid the bindings snapshot watermarks on (`store-relay-ops.ts` `listBindings`):
    // AUTOINCREMENT never hands a deleted binding's rowid to a later one, so a binding made after a
    // snapshot can never fall under its watermark, even when retention deleted the newest row.
    `CREATE TABLE bindings (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      binding_id TEXT NOT NULL UNIQUE,
      schema_version INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      status TEXT NOT NULL CHECK (status IN ('active', 'detached', 'expired')),
      platform TEXT NOT NULL CHECK (platform IN ('discord', 'telegram', 'slack', 'notion', 'feishu', 'herdr', 'custom', 'whatsapp')),
      account_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      root_message_id TEXT,
      progress_message_id TEXT,
      session_realm_id TEXT NOT NULL,
      session_durable_id TEXT NOT NULL,
      direction_inbound INTEGER NOT NULL CHECK (direction_inbound IN (0, 1)),
      direction_outbound INTEGER NOT NULL CHECK (direction_outbound IN (0, 1)),
      inbound_mode TEXT NOT NULL CHECK (inbound_mode IN ('auto', 'follow_up')),
      outbound_events TEXT NOT NULL,
      policy_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      lease_started_at TEXT NOT NULL,
      ttl_seconds INTEGER,
      expires_at TEXT,
      CHECK (direction_inbound = 1 OR direction_outbound = 1)
    )`,
    "CREATE UNIQUE INDEX bindings_one_active_thread ON bindings (platform, account_id, chat_id, thread_id) WHERE status = 'active'",
    "CREATE INDEX bindings_session ON bindings (session_durable_id, status)",
    // `question_closed` is reserved for question closure (a follow-up writes it when the session's
    // question ends); nothing writes it yet, but a CHECK cannot be widened after release without a rebuild.
    `CREATE TABLE outbox (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      binding_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      event_kind TEXT NOT NULL CHECK (event_kind IN ('milestone', 'report', 'question', 'completion', 'question_closed')),
      payload TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'acked')),
      provider_message_id TEXT,
      created_at INTEGER NOT NULL,
      acked_at INTEGER
    )`,
    "CREATE INDEX outbox_binding_cursor ON outbox (binding_id, cursor)",
    `CREATE TABLE gateway_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,
  ],
  // v2 (todo 13): the relay side of bindings. Additive only: the session's incarnation (which
  // runtime registered it last, so a reply token outlives neither a restart nor a rebind), the
  // question/answer/completion columns of an outbox row, each binding's consumer cursor, and the
  // completions armed by `thread_report` that the session's next settle turns into outbox rows.
  // The store's realm id and reply-token secret are seeded here, once, so opening a migrated store
  // never takes the write lock.
  [
    "ALTER TABLE session_meta ADD COLUMN incarnation TEXT",
    "ALTER TABLE outbox ADD COLUMN session_durable_id TEXT",
    "ALTER TABLE outbox ADD COLUMN reply_token TEXT",
    "ALTER TABLE outbox ADD COLUMN ui_request_id TEXT",
    "ALTER TABLE outbox ADD COLUMN incarnation TEXT",
    // `expired` and `cancelled` are reserved for question closure (the session's terminal question
    // outcome); nothing writes them yet, but a CHECK cannot be widened after release without a rebuild.
    "ALTER TABLE outbox ADD COLUMN question_state TEXT CHECK (question_state IS NULL OR question_state IN ('pending', 'answered', 'expired', 'cancelled'))",
    "ALTER TABLE outbox ADD COLUMN answer TEXT",
    "ALTER TABLE outbox ADD COLUMN answered_at INTEGER",
    "ALTER TABLE outbox ADD COLUMN outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed', 'failed', 'cancelled'))",
    "CREATE UNIQUE INDEX outbox_reply_token ON outbox (reply_token) WHERE reply_token IS NOT NULL",
    `CREATE TABLE outbox_cursors (
      binding_id TEXT PRIMARY KEY,
      acked_cursor INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    // One row per arm (`arm_seq`), never one per binding: a later run's arm of the same binding must
    // not replace the arm of a run that settled while its completion write was still outstanding.
    `CREATE TABLE completion_arms (
      arm_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      session_durable_id TEXT NOT NULL,
      binding_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      text TEXT NOT NULL,
      armed_at INTEGER NOT NULL
    )`,
    "CREATE INDEX completion_arms_session ON completion_arms (session_durable_id, armed_at)",
    "INSERT OR IGNORE INTO gateway_meta (key, value) VALUES ('realm_id', 'realm-' || lower(hex(randomblob(16))))",
    "INSERT OR IGNORE INTO gateway_meta (key, value) VALUES ('token_secret', lower(hex(randomblob(32))))",
  ],
  // v3: which extension UI request a question row answers (the answer's wire shape depends on it;
  // NULL when the session declared none), and whether a claimed answer is still being handed over
  // (`in_flight`) or reached the session (`delivered`; NULL on rows answered before v3, which count as
  // a claim made at their `answered_at`).
  [
    "ALTER TABLE outbox ADD COLUMN ui_request_kind TEXT CHECK (ui_request_kind IS NULL OR ui_request_kind IN ('question', 'select', 'confirm', 'input', 'editor'))",
    "ALTER TABLE outbox ADD COLUMN answer_state TEXT CHECK (answer_state IS NULL OR answer_state IN ('in_flight', 'delivered'))",
  ],
  // v4: who answered a question (`answered_by`, the connector's author record as JSON). NULL on a
  // question answered without an author, and on every row answered before v4.
  ["ALTER TABLE outbox ADD COLUMN answered_by TEXT"],
  // v5: the session's published control endpoint, fenced by its existing incarnation.
  [
    "ALTER TABLE session_meta ADD COLUMN endpoint_socket TEXT",
    "ALTER TABLE session_meta ADD COLUMN endpoint_kind TEXT CHECK (endpoint_kind IS NULL OR endpoint_kind IN ('tui', 'rpc_host'))",
  ],
  // v6: the store extension registry (each extension's applied migration version) and the connector
  // author an extension enqueue records on its delivery (`actor_user_id`, NULL without an author).
  [
    "CREATE TABLE extension_schema (name TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    "ALTER TABLE deliveries ADD COLUMN actor_user_id TEXT",
    "CREATE TABLE extension_objects (type TEXT NOT NULL, name TEXT NOT NULL, owner TEXT, PRIMARY KEY (type, name))",
    "INSERT INTO extension_objects (type, name, owner) SELECT type, name, NULL FROM sqlite_schema",
  ],
  // v7: `whatsapp` is a binding platform (a WhatsApp connector binds its chats here).
  // SQLite cannot widen a CHECK in place, so `bindings` is rebuilt with the widened list; every
  // column is carried over verbatim and the two indexes are recreated before the old table drops.
  // This step runs with foreign_keys OFF (set in migrate()): a table drop would otherwise fire
  // foreign-key actions from any extension table referencing `bindings`. The AUTOINCREMENT
  // high-water mark is carried over so a deleted newest row's key is never reused. Before the
  // version bump commits, migrate() runs PRAGMA foreign_key_check from TypeScript and throws
  // (rolling back to v6) if the step introduced a violation referencing `bindings`.
  [
    `CREATE TABLE bindings_v7 (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      binding_id TEXT NOT NULL UNIQUE,
      schema_version INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      status TEXT NOT NULL CHECK (status IN ('active', 'detached', 'expired')),
      platform TEXT NOT NULL CHECK (platform IN ('discord', 'telegram', 'slack', 'notion', 'feishu', 'herdr', 'custom', 'whatsapp')),
      account_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      root_message_id TEXT,
      progress_message_id TEXT,
      session_realm_id TEXT NOT NULL,
      session_durable_id TEXT NOT NULL,
      direction_inbound INTEGER NOT NULL CHECK (direction_inbound IN (0, 1)),
      direction_outbound INTEGER NOT NULL CHECK (direction_outbound IN (0, 1)),
      inbound_mode TEXT NOT NULL CHECK (inbound_mode IN ('auto', 'follow_up')),
      outbound_events TEXT NOT NULL,
      policy_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      lease_started_at TEXT NOT NULL,
      ttl_seconds INTEGER,
      expires_at TEXT,
      CHECK (direction_inbound = 1 OR direction_outbound = 1)
    )`,
    "INSERT INTO bindings_v7 SELECT seq, binding_id, schema_version, revision, status, platform, account_id, chat_id, thread_id, root_message_id, progress_message_id, session_realm_id, session_durable_id, direction_inbound, direction_outbound, inbound_mode, outbound_events, policy_id, created_at, updated_at, lease_started_at, ttl_seconds, expires_at FROM bindings",
    "UPDATE sqlite_sequence SET seq = (SELECT seq FROM sqlite_sequence WHERE name = 'bindings') WHERE name = 'bindings_v7'",
    "DROP TABLE bindings",
    "ALTER TABLE bindings_v7 RENAME TO bindings",
    "CREATE UNIQUE INDEX bindings_one_active_thread ON bindings (platform, account_id, chat_id, thread_id) WHERE status = 'active'",
    "CREATE INDEX bindings_session ON bindings (session_durable_id, status)",
  ],
  // v8: new deliveries require sender provenance; old envelopes are not rewritten.
  PROVENANCE_MIGRATION,

  // v9 (todo 14): who thread_create'd which session (`thread_creations`, durable so a parent is still
  // recognised after a host handoff or restart), and each store extension's persisted descriptor
  // (`extension_registrations`: module URL, migrations, session-callable ops, wake dir), upserted by
  // name, so an engine process lists the session tools another process registered.
  // A store a build from before the renumber migrated already sits at v8 with these tables but without
  // the provenance trigger, so this step replays v8 (idempotent) and creates only what is missing.
  [
    ...PROVENANCE_MIGRATION,
    `CREATE TABLE IF NOT EXISTS thread_creations (
      creator_durable_id TEXT NOT NULL,
      created_durable_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (creator_durable_id, created_durable_id)
    )`,
    "CREATE TABLE IF NOT EXISTS extension_registrations (name TEXT PRIMARY KEY, descriptor_json TEXT NOT NULL, updated_at INTEGER NOT NULL)",
    `INSERT OR IGNORE INTO extension_objects (type, name, owner)
     SELECT s.type, s.name, NULL FROM sqlite_schema s
     WHERE NOT EXISTS (SELECT 1 FROM extension_objects e WHERE e.type = s.type AND e.name = s.name COLLATE NOCASE)`,
  ],

  // v10: a receipts table (kept for existing stores; no longer written).
  [
    ...PROVENANCE_MIGRATION,
    `CREATE TABLE IF NOT EXISTS toolkit_replay_receipts (
      replay_key TEXT PRIMARY KEY,
      op TEXT NOT NULL,
      args_sha256 TEXT NOT NULL,
      result_json TEXT NOT NULL,
      turn_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS toolkit_replay_receipts_turn_at ON toolkit_replay_receipts (turn_at)",
    `INSERT OR IGNORE INTO extension_objects (type, name, owner)
     SELECT s.type, s.name, NULL FROM sqlite_schema s
     WHERE NOT EXISTS (SELECT 1 FROM extension_objects e WHERE e.type = s.type AND e.name = s.name COLLATE NOCASE)`,
  ],

  // v11 (#13014): what the receiver was parked on when its drain queued a delivery; NULL when it was not, and on older rows.
  ["ALTER TABLE deliveries ADD COLUMN wait_kind TEXT CHECK (wait_kind IS NULL OR wait_kind = 'approval')"],

  // v12 (#13037): a delivery taken in from another device for a session that is not running. `ledger_id` is the engine's
  // ledger key for it (`device:<attested device>/<sender's delivery id>`), the key the drain admits it under and the
  // reconcile, the transcript scan and the cause lookup match on; the two text columns hold the sender's rendered text and
  // display text verbatim. All three are NULL on every other row, which behaves exactly as before.
  [
    "ALTER TABLE deliveries ADD COLUMN ledger_id TEXT",
    "ALTER TABLE deliveries ADD COLUMN verbatim_text TEXT",
    "ALTER TABLE deliveries ADD COLUMN verbatim_display_text TEXT",
    "CREATE UNIQUE INDEX deliveries_ledger ON deliveries (ledger_id) WHERE ledger_id IS NOT NULL",
    "INSERT OR IGNORE INTO extension_objects (type, name, owner) VALUES ('index', 'deliveries_ledger', NULL)",
  ],

  // v13 (#13037): one row per session a wake asked for or opened and that has not ended. A row past `requested` holds one
  // of the store's places (the cap); `lease_owner` is the carrier's process identity and `generation` fences its writes;
  // `attempts` and `next_attempt_at` are set when an open failed for a transient reason and the row went back to `requested`.
  // Idempotent, so a store rewound to v12 re-runs it without touching the rows it holds.
  [
    `CREATE TABLE IF NOT EXISTS woken_sessions (
      durable_id TEXT PRIMARY KEY,
      session_file TEXT NOT NULL,
      host_instance TEXT,
      state TEXT NOT NULL CHECK (state IN ('requested', 'opening', 'open', 'closing')),
      requested_at INTEGER NOT NULL,
      opened_at INTEGER,
      first_waiting_at INTEGER,
      lease_owner TEXT,
      lease_expires_at INTEGER,
      generation INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER
    )`,
    "CREATE INDEX IF NOT EXISTS woken_sessions_state ON woken_sessions (state)",
    "INSERT OR IGNORE INTO extension_objects (type, name, owner) VALUES ('table', 'woken_sessions', NULL)",
    "INSERT OR IGNORE INTO extension_objects (type, name, owner) VALUES ('index', 'woken_sessions_state', NULL)",
  ],

  // v14 (#13037): what the carrier and the consumer keep beside the woken row. `session_wait`: a session found held or
  // waiting for a person, with its hold kinds and the size of its file then (a changed size allows one new probe).
  // `wake_counts`: consecutive wakes per session, and the input revision they were counted at; it outlives the row.
  // `intake_marks`: per sender device and session, the newest command that committed a new intake row; `intake_commands`:
  // the command id each intake row was committed under (A5.3: an answer names it, a deduplicated repeat included). Idempotent.
  [
    `CREATE TABLE IF NOT EXISTS session_wait (
      durable_id TEXT PRIMARY KEY,
      wait TEXT NOT NULL CHECK (wait IN ('held', 'waiting')),
      hold_kinds TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      written_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS wake_counts (
      durable_id TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      human_input_revision INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS intake_marks (
      sender_device TEXT NOT NULL,
      session_id TEXT NOT NULL,
      last_command_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (sender_device, session_id)
    )`,
    "INSERT OR IGNORE INTO extension_objects (type, name, owner) VALUES ('table', 'session_wait', NULL)",
    "INSERT OR IGNORE INTO extension_objects (type, name, owner) VALUES ('table', 'wake_counts', NULL)",
    `CREATE TABLE IF NOT EXISTS intake_commands (
      ledger_id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL
    )`,
    "INSERT OR IGNORE INTO extension_objects (type, name, owner) VALUES ('table', 'intake_marks', NULL)",
    "INSERT OR IGNORE INTO extension_objects (type, name, owner) VALUES ('table', 'intake_commands', NULL)",
  ],

  // v15 (#14333): `start` is a lane: a delivery that began a turn on an idle session records it, so its result and the
  // header its receiver reads say what happened instead of `follow_up`. SQLite cannot widen a CHECK in place, so
  // `deliveries` is rebuilt the way v7 rebuilt `bindings`: every column (the later ALTERs' included, in their order) and
  // every rowid carried over, the four indexes and the v8 provenance trigger recreated before the step commits. It runs
  // with foreign_keys OFF and a foreign_key_check on `deliveries` before the bump (migrate()).
  [
    `CREATE TABLE deliveries_v15 (
      delivery_id TEXT PRIMARY KEY,
      target_durable_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      sender TEXT NOT NULL,
      sender_turn TEXT,
      envelope TEXT NOT NULL,
      body TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      mode_requested TEXT NOT NULL CHECK (mode_requested IN ('auto', 'steer', 'follow_up')),
      mode_effective TEXT CHECK (mode_effective IS NULL OR mode_effective IN ('start', 'steer', 'follow_up')),
      expected_turn_id INTEGER,
      state TEXT NOT NULL CHECK (state IN ('queued', 'admitting', 'admitted', 'applied', 'refused', 'uncertain')),
      reason TEXT,
      admitted_by TEXT,
      claimed_at INTEGER,
      attempt INTEGER NOT NULL DEFAULT 0,
      admission_kind TEXT,
      turn_epoch INTEGER,
      root_id TEXT NOT NULL,
      hop INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      binding_id TEXT,
      binding_revision INTEGER,
      actor_user_id TEXT,
      wait_kind TEXT CHECK (wait_kind IS NULL OR wait_kind = 'approval'),
      ledger_id TEXT,
      verbatim_text TEXT,
      verbatim_display_text TEXT,
      UNIQUE (target_durable_id, seq)
    )`,
    `INSERT INTO deliveries_v15 (rowid, ${DELIVERY_COLUMNS}) SELECT rowid, ${DELIVERY_COLUMNS} FROM deliveries`,
    "DROP TABLE deliveries",
    "ALTER TABLE deliveries_v15 RENAME TO deliveries",
    "CREATE INDEX deliveries_target_state_seq ON deliveries (target_durable_id, state, seq)",
    "CREATE INDEX deliveries_root ON deliveries (root_id)",
    "CREATE INDEX deliveries_sender_turn ON deliveries (sender, sender_turn)",
    "CREATE UNIQUE INDEX deliveries_ledger ON deliveries (ledger_id) WHERE ledger_id IS NOT NULL",
    ...PROVENANCE_MIGRATION,
  ],

  // v16 (#14428): a sender's collapse key, so a repeat replaces its earlier undelivered delivery to the same target.
  [
    "ALTER TABLE deliveries ADD COLUMN collapse_key TEXT",
    "CREATE INDEX deliveries_collapse ON deliveries (target_durable_id, sender, collapse_key) WHERE collapse_key IS NOT NULL",
  ],

  // v17 (#15221 row 25): the sub-session ledger. A creation row names the devices of both ends (hints only: rows are
  // keyed by durable ids, so a store restored under a new device id still resolves) and the opener it was handed over
  // from; the opener's device and the hosting device each hold the row. `thread_metadata` is one opaque JSON value per
  // thread, at most 4 KB, which the product stores and never reads.
  [
    ...LEDGER_COLUMNS.map((column) => `ALTER TABLE thread_creations ADD COLUMN ${column} TEXT`),
    "CREATE INDEX IF NOT EXISTS thread_creations_created ON thread_creations (created_durable_id, created_at)",
    `CREATE TABLE IF NOT EXISTS thread_metadata (
      durable_id TEXT PRIMARY KEY,
      value_json TEXT NOT NULL CHECK (length(CAST(value_json AS BLOB)) <= 4096),
      updated_by TEXT,
      updated_at INTEGER NOT NULL
    )`,
  ],

  // v18 (#15221 row 25): which outside send's notice a session already passed on to its opener, so a repeat or a cycle of
  // openers ends. Its own step, after the ledger's: a store that reached v17 gains only this table.
  [
    `CREATE TABLE IF NOT EXISTS subsession_notices (
      durable_id TEXT NOT NULL,
      notice_id TEXT NOT NULL,
      seen_at INTEGER NOT NULL,
      PRIMARY KEY (durable_id, notice_id)
    )`,
  ],
  RECEIPT_KEY_FORMAT,

  // v20 (#15871): the turn id a queued follow-up was promised at enqueue, and the highest turn id each session reported
  // issuing, so a reservation never names a turn the session already ran.
  TURN_RESERVATION_COLUMNS.map(([table, column]) => `ALTER TABLE ${table} ADD COLUMN ${column} INTEGER`),

  // v21: partial indexes for hot sweep and receipt-reconciliation queries so historical applied/refused deliveries and
  // unrelated receipts are never full-scanned (including under write locks).
  [
    "CREATE INDEX IF NOT EXISTS deliveries_claimed_state ON deliveries (state, expires_at, target_durable_id) WHERE state IN ('admitting', 'admitted')",
    "CREATE INDEX IF NOT EXISTS deliveries_queued_expiry ON deliveries (expires_at, target_durable_id) WHERE state = 'queued'",
    "CREATE INDEX IF NOT EXISTS receipts_delivery_id ON receipts (delivery_id, operation, principal) WHERE delivery_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS receipts_remote_delivery_id ON receipts (principal, operation, json_extract(result, '$.delivery_id')) WHERE status = 'completed' AND json_valid(result)",
  ],

  // v22: retention-sweep indexes so runRetentionSweep() never full-scans historical terminal deliveries, causal_roots,
  // rate_buckets, or active session_meta rows while holding the BEGIN IMMEDIATE write lock.
  [
    "CREATE INDEX IF NOT EXISTS deliveries_terminal_retention ON deliveries (updated_at, delivery_id) WHERE state IN ('applied', 'refused')",
    "CREATE INDEX IF NOT EXISTS causal_roots_expiry ON causal_roots (expires_at, root_id)",
    "CREATE INDEX IF NOT EXISTS rate_buckets_updated ON rate_buckets (updated_at)",
    "CREATE INDEX IF NOT EXISTS session_meta_idle ON session_meta (durable_id) WHERE incarnation IS NULL",
  ],

  // v23 (#18164): promised-turn lookups read the last entry of a partial covering index instead of every delivery the
  // session ever got. `deliveries_reserved_turn` serves the next promise over all states; the open-only twin serves the
  // drain's floor, so a terminal promise above every open one cannot make that lookup walk history either. Both are
  // partial on a promised id, so rows that never promised a turn carry no entry. Indexes only: an older binary on the
  // same store keeps its queries and SQLite maintains these for its writes.
  RESERVED_TURN_DDL,

  // v24: list every session with open work in target order without reading terminal deliveries.
  [
    // Early builds of #18458 used v23 for this index alone. Repair that layout too.
    ...RESERVED_TURN_DDL,
    "CREATE INDEX IF NOT EXISTS deliveries_open_sessions ON deliveries (target_durable_id, state) WHERE state IN ('queued', 'admitting', 'admitted')",
  ],
]

/**
 * Migration indexes (0-based) that rebuild a table to widen a CHECK, by the table they rebuild: migrate() runs them with
 * foreign_keys OFF and refuses the bump when the step left a foreign-key violation referencing that table.
 */
export const GATEWAY_TABLE_REBUILDS: ReadonlyMap<number, string> = new Map([
  [6, "bindings"],
  [14, "deliveries"],
])

/**
 * Per migration (same index as GATEWAY_MIGRATIONS): the oldest gateway schema whose code may keep reading and writing a
 * store this step has reached (#14382). A step that only adds what older code never reads (a nullable column, an index)
 * or widens a CHECK to a value older code passes through as data keeps the floor; a step that changes what a column older
 * code uses means sets it to its own version. Steps up to v14 predate the floor and claim nothing.
 * v15 widens `deliveries.mode_effective` with `start`, which a v14 reader reports as the lane name it is; v16 adds the
 * nullable `collapse_key`, which v14 writers leave NULL (no collapse). v17 adds nullable creation columns and a table
 * older code never reads. v20 adds nullable reservation columns: an older drain admits a reserved follow-up the old way.
 * v21-v24 add indexes only, which older code never reads and SQLite maintains for its writes.
 * Only a binary that reads the floor relies on it (#14622 review M6): binaries released before it, schema 14 included,
 * refuse every store newer than their own schema whatever floor it carries.
 */
const GATEWAY_READER_FLOORS: readonly number[] = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14,
]

export const GATEWAY_READER_FLOOR_KEY = "reader_floor"

/** The oldest schema a binary must know to use a store at `version`: the highest floor of the steps that reached it. */
export function gatewayReaderFloor(version: number): number {
  // Checked here, not at module load: a top-level statement would keep this module (and every migration's SQL) in
  // bundles that import only its error class. Every store open computes a floor, so a missing entry still fails loudly.
  if (GATEWAY_READER_FLOORS.length !== GATEWAY_MIGRATIONS.length) {
    throw new Error(
      `GATEWAY_READER_FLOORS has ${GATEWAY_READER_FLOORS.length} entries for ${GATEWAY_MIGRATIONS.length} migrations: declare the new step's floor`,
    )
  }
  return GATEWAY_READER_FLOORS.slice(0, version).reduce((floor, step) => Math.max(floor, step), 0)
}

export const GATEWAY_TABLES = [
  "deliveries",
  "receipts",
  "causal_roots",
  "causal_edges",
  "rate_buckets",
  "session_meta",
  "bindings",
  "outbox",
  "gateway_meta",
  "outbox_cursors",
  "completion_arms",
  "extension_schema",
  "extension_objects",
  "thread_creations",
  "thread_metadata",
  "subsession_notices",
  "extension_registrations",
  "toolkit_replay_receipts",
  "woken_sessions",
  "session_wait",
  "wake_counts",
  "intake_marks",
  "intake_commands",
] as const
