/**
 * Every statement the gateway store runs. Loaded only inside the store worker thread, which owns
 * the one `DatabaseSync` connection, so nothing here ever runs on a session loop.
 *
 * Wake protocol, sender half (`enqueue`): `BEGIN IMMEDIATE` takes the store's single write lock,
 * the row, receipt, causal edge and budgets are written, the target's inbox marker is created
 * `O_EXCL` while the lock is still held, then `COMMIT`. A receiver whose inbox watcher fires on
 * the marker starts its drain with its own `BEGIN IMMEDIATE` (`reconcile`), which cannot succeed
 * until this transaction is fully published or fully rolled back - so a notification is only ever
 * early, never late, and every marker a lock holder sees names a row that is visible or gone.
 * An enqueue joined to an extension's transaction follows the same ordering: its marker is created
 * under the lock and removed by the rollback compensation when the operation does not commit, so a
 * committed delivery always has its marker and a rolled-back one never keeps it.
 */
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { userInfo } from "node:os"
import { join } from "node:path"

import {
  GATEWAY_RECEIPT_RETENTION_MS,
  PAIR_BUCKET_BURST,
  PAIR_BUCKET_REFILL_MS,
  QUEUED_TTL_MS,
  RETENTION_SWEEP_BATCH,
  ROOT_LIFETIME_MS,
  SESSION_CONTROL_DELIVERY_TYPE,
  SESSION_RELEASED_ENTRY_TYPE,
  OPEN_STATES,
} from "./constants"
import { pairLoopGuardMessage } from "../errors"
import { engineTurnCapOf, type EngineTurnCap } from "./adapter"
import { backlogRefusal } from "./backlog"
import { findDiskSessions } from "../address-book"
import { readLegacyMailbox } from "./legacy-mailbox"
import { gatewayDatabasePath, gatewayInboxDirectory, gatewayRootDirectory } from "./paths"
import { isClaimantDead, sameProcess } from "./process-identity"
import { deleteExpiredReceipt, sweepRetentionIfDue } from "./store-retention"
import { resultFromRow } from "./result"
import { isProvenance } from "./provenance-record"
import { NOTE_TURN_ISSUED_SQL, reserveTurn, turnFloor } from "./turn-reservation"
import {
  isDevBuildRuntime,
  isSharedAgentDir,
  isSharedStoreFile,
  isUnlaunchedSourceRun,
} from "../../agent-home/dev-build-runtime"
import {
  GATEWAY_MIGRATIONS,
  GATEWAY_READER_FLOOR_KEY,
  GATEWAY_TABLE_REBUILDS,
  GatewaySchemaVersionError,
  gatewayReaderFloor,
} from "./schema"
import { lockWaitExceeded } from "./lock-wait"
import { isBusyError, type Sql, type SqlRow, type SqlValue } from "./sql"
import type {
  ClaimOutcome,
  ClaimRequest,
  StoredDeliveryEnvelope,
  DeliveryRow,
  DeliveryState,
  EnqueueOutcome,
  EnqueueRequest,
  GatewayStoreConfig,
  GatewayStoreEvent,
  GatewayStoreStats,
  LegacyMailboxSkip,
  ProcessIdentity,
  ReconcileOutcome,
  ReconcileRequest,
  RecordOutcomeRequest,
  ReceiptOutcome,
  RefusalNotice,
  RefusalReason,
  StoreRefusal,
} from "./types"

export type StoreContext = {
  readonly sql: Sql
  readonly config: GatewayStoreConfig
  readonly self: ProcessIdentity
  readonly stats: { writes: number; marker_unlinks: number; transactions: number }
  readonly emit: (event: GatewayStoreEvent) => void
  readonly hook: (name: "beforeDbCommit" | "afterDbCommit") => Promise<void>
  readonly delay: (ms: number) => Promise<void>
  /** The database file the worker opened, links resolved; absent on a context no worker opened. */
  readonly databasePath?: string
  /** Present only on a context joining an extension's outer transaction. */
  readonly afterCommit?: (() => void)[]
  /** Filesystem compensations run when a joined extension transaction rolls back (e.g. removing the wake markers it created early). */
  readonly afterRollback?: (() => void)[]
}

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
  "wait_kind",
  "turn_epoch",
  "root_id",
  "hop",
  "created_at",
  "updated_at",
  "expires_at",
  "ledger_id",
  "verbatim_text",
  "verbatim_display_text",
  "collapse_key",
  "reserved_turn_epoch",
] as const

const DURABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

function refused(
  code: StoreRefusal["code"],
  message: string,
  details?: Readonly<Record<string, unknown>>,
): StoreRefusal {
  return { kind: "refused", code, message, ...(details === undefined ? {} : { details }) }
}

function rowFrom(record: SqlRow): DeliveryRow {
  const nullableNumber = (value: unknown): number | null =>
    value === null || value === undefined ? null : Number(value)
  return {
    delivery_id: String(record.delivery_id),
    target_durable_id: String(record.target_durable_id),
    seq: Number(record.seq),
    sender: String(record.sender),
    sender_turn: record.sender_turn === null ? null : String(record.sender_turn),
    envelope: JSON.parse(String(record.envelope)) as StoredDeliveryEnvelope,
    body: String(record.body),
    bytes: Number(record.bytes),
    mode_requested: record.mode_requested as DeliveryRow["mode_requested"],
    mode_effective: (record.mode_effective ?? null) as DeliveryRow["mode_effective"],
    expected_turn_id: nullableNumber(record.expected_turn_id),
    state: record.state as DeliveryState,
    reason: record.reason === null ? null : String(record.reason),
    admitted_by: record.admitted_by === null ? null : (JSON.parse(String(record.admitted_by)) as ProcessIdentity),
    claimed_at: nullableNumber(record.claimed_at),
    attempt: Number(record.attempt),
    admission_kind: record.admission_kind === null ? null : String(record.admission_kind),
    wait_kind: record.wait_kind === "approval" ? "approval" : null,
    engine_turn_cap: storedEngineTurnCap(record),
    turn_epoch: nullableNumber(record.turn_epoch),
    root_id: String(record.root_id),
    hop: Number(record.hop),
    created_at: Number(record.created_at),
    updated_at: Number(record.updated_at),
    expires_at: Number(record.expires_at),
    ledger_id: nullableString(record.ledger_id),
    verbatim_text: nullableString(record.verbatim_text),
    verbatim_display_text: nullableString(record.verbatim_display_text),
    collapse_key: nullableString(record.collapse_key),
    reserved_turn_epoch: nullableNumber(record.reserved_turn_epoch),
  }
}

/**
 * An admitted `held` row keeps the engine-turn cap it waits behind in `reason` (senpi#7138), a column only a refused row
 * otherwise uses: no schema step, and an older binary, which reads `reason` on refused rows only, still reads the row as
 * a held one.
 */
function storedEngineTurnCap(record: Record<string, unknown>): EngineTurnCap | null {
  if ((record.state !== "admitted" && record.state !== "applied") || record.admission_kind !== "held") return null
  if (typeof record.reason !== "string") return null
  try {
    return engineTurnCapOf((JSON.parse(record.reason) as { engine_turn_cap?: unknown }).engine_turn_cap) ?? null
  } catch {
    return null
  }
}

function storedReasonOf(cap: EngineTurnCap | undefined): string | null {
  return cap === undefined ? null : JSON.stringify({ engine_turn_cap: cap })
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

/** The id the engine's ledger knows a row by: its ledger id when it was taken in from another device, else its row id. */
function engineKey(row: DeliveryRow): string {
  return row.ledger_id ?? row.delivery_id
}

export function selectRows(
  ctx: StoreContext,
  where: string,
  params: readonly SqlValue[],
  orderBy?: string,
): DeliveryRow[] {
  return ctx.sql
    .all(DELIVERY_COLUMNS, `SELECT ${DELIVERY_COLUMNS.join(", ")} FROM deliveries WHERE ${where}`, params, orderBy)
    .map(rowFrom)
}

function selectRow(ctx: StoreContext, deliveryId: string): DeliveryRow | undefined {
  return selectRows(ctx, "delivery_id = ?", [deliveryId])[0]
}

export function write(ctx: StoreContext, sql: string, params: readonly SqlValue[] = []): number {
  endReadSnapshot(ctx)
  const changed = ctx.sql.run(sql, params)
  ctx.stats.writes += changed
  return changed
}

function queuePosition(ctx: StoreContext, row: DeliveryRow): number {
  if (row.state !== "queued" && row.state !== "admitting" && row.state !== "admitted") return 0
  const found = ctx.sql.one(
    ["n"],
    `SELECT COUNT(*) AS n FROM deliveries WHERE target_durable_id = ? AND state IN ${OPEN_STATES} AND seq <= ?`,
    [row.target_durable_id, row.seq],
  )
  return Number(found?.n ?? 1)
}

async function beginImmediate(ctx: StoreContext, op: string, retryUntilLocked: boolean): Promise<boolean> {
  if (ctx.afterCommit !== undefined) {
    ctx.sql.exec("SAVEPOINT gateway_enqueue")
    return true
  }
  endReadSnapshot(ctx)
  const started = Date.now()
  for (;;) {
    try {
      ctx.sql.exec("BEGIN IMMEDIATE")
      ctx.stats.transactions++
      return lockedSchemaCheck(ctx)
    } catch (error) {
      if (!isBusyError(error)) throw error
      ctx.emit({ kind: "busy", op })
      if (!retryUntilLocked) return false
      // The protocol's only timer: a writer suspended while holding the lock (SIGSTOP, ^Z) makes
      // BEGIN IMMEDIATE time out; retry once per busy_timeout until it continues or dies. The
      // operation gives up before its total wait could pass `lock_wait_max_ms` (the next attempt
      // sleeps busy_timeout, then may block busy_timeout more), so it never stalls the worker and
      // every call queued behind it; the callers that must not give up re-arm their own retry.
      const waited = Date.now() - started
      if (waited + 2 * ctx.config.busy_timeout_ms > ctx.config.lock_wait_max_ms) {
        ctx.emit({ kind: "lock_wait_exceeded", op, waited_ms: waited })
        throw lockWaitExceeded(op, waited, ctx.config.lock_wait_max_ms)
      }
      await ctx.delay(ctx.config.busy_timeout_ms)
    }
  }
}

/** Connections holding the read snapshot an op's schema check opened (#14622 review M7). */
const readSnapshots = new WeakSet<Sql>()

/**
 * Runs one store op inside the read snapshot its schema check opens (#14622 review M7): a migration another process
 * commits after the check stays invisible to the op's reads, so they never meet a schema the check did not accept. A
 * write leaves the snapshot first (`beginImmediate`, `write`) and checks the schema again under its write lock.
 */
export async function inCheckedSnapshot<T>(ctx: StoreContext, body: () => T | Promise<T>): Promise<T> {
  ctx.sql.exec("BEGIN")
  readSnapshots.add(ctx.sql)
  try {
    schemaVersion(ctx)
    return await body()
  } finally {
    endReadSnapshot(ctx)
  }
}

function endReadSnapshot(ctx: StoreContext): void {
  // The snapshot only ever read, so ending it cannot fail on a write conflict.
  if (readSnapshots.delete(ctx.sql)) ctx.sql.exec("COMMIT")
}

/**
 * Checks the store's schema under the write lock just taken (#14622 review M5): a newer binary may have migrated the
 * store after this worker opened it, and a store this binary no longer meets is refused before anything is written.
 */
function lockedSchemaCheck(ctx: StoreContext): true {
  try {
    schemaVersion(ctx)
  } catch (error) {
    rollbackQuietly(ctx)
    throw error
  }
  return true
}

function rollbackQuietly(ctx: StoreContext): void {
  try {
    ctx.sql.exec(ctx.afterCommit === undefined ? "ROLLBACK" : "ROLLBACK TO gateway_enqueue; RELEASE gateway_enqueue")
  } catch {
    return
  }
}

export async function transaction<T>(ctx: StoreContext, op: string, body: () => T | Promise<T>): Promise<T> {
  if (ctx.afterCommit !== undefined) return await body()
  await beginImmediate(ctx, op, true)
  try {
    const value = await body()
    ctx.sql.exec("COMMIT")
    return value
  } catch (error) {
    rollbackQuietly(ctx)
    throw error
  }
}

export function createMarker(
  ctx: StoreContext,
  targetDurableId: string,
  deliveryId: string,
  allowExisting: boolean,
): string {
  const directory = gatewayInboxDirectory(ctx.config.agent_dir, targetDurableId)
  // The marker is created eagerly, inside the transaction like a core enqueue: a committed
  // delivery always has its wake, and the rollback compensation removes it when the joined
  // operation does not commit. A receiver's reconcile deletes the marker of a row that never
  // landed, so an early marker is only ever early.
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, deliveryId)
  let fd: number
  try {
    fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
  } catch (error) {
    if (allowExisting && error instanceof Error && "code" in error && error.code === "EEXIST") return path
    throw error
  }
  try {
    writeSync(fd, JSON.stringify({ pid: ctx.self.pid, process_start_time: ctx.self.process_start_time }))
  } finally {
    closeSync(fd)
  }
  ctx.afterRollback?.push(() => rmSync(path, { force: true }))
  return path
}

/**
 * Publishes the inbox markers of a session's queued rows again (#15297), each renamed over its own name, so the
 * session's inbox watch runs its drain. A carrier's wake that leaves `opening` without opening the session lifted the
 * gate under which that session's own drain admitted nothing (A3.1.5); without a new edge the rows would wait for the
 * next send. A marker is only ever early, so a spurious one costs a drain pass that finds nothing.
 */
export function republishQueuedMarkers(ctx: StoreContext, targetDurableId: string): void {
  const directory = gatewayInboxDirectory(ctx.config.agent_dir, targetDurableId)
  const staging = gatewayRootDirectory(ctx.config.agent_dir)
  for (const row of selectRows(ctx, "target_durable_id = ? AND state = 'queued'", [targetDurableId], "seq")) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const temporary = join(staging, `.marker-${row.delivery_id}.${randomUUID()}.tmp`)
    writeFileSync(temporary, JSON.stringify({ pid: ctx.self.pid, process_start_time: ctx.self.process_start_time }), {
      mode: 0o600,
    })
    renameSync(temporary, join(directory, row.delivery_id))
  }
}

export function unlinkMarker(ctx: StoreContext, targetDurableId: string, deliveryId: string): void {
  if (ctx.afterCommit !== undefined) {
    ctx.afterCommit.push(() => unlinkMarker({ ...ctx, afterCommit: undefined }, targetDurableId, deliveryId))
    return
  }
  const path = join(gatewayInboxDirectory(ctx.config.agent_dir, targetDurableId), deliveryId)
  try {
    rmSync(path)
    ctx.stats.marker_unlinks++
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
  }
}

function markerNames(ctx: StoreContext, targetDurableId: string): string[] {
  try {
    return readdirSync(gatewayInboxDirectory(ctx.config.agent_dir, targetDurableId)).filter(
      (name) => !name.startsWith("."),
    )
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
}

export function allocateSeq(ctx: StoreContext, targetDurableId: string): number {
  const meta = ctx.sql.one(["next_seq"], "SELECT next_seq FROM session_meta WHERE durable_id = ?", [targetDurableId])
  const seq =
    meta === undefined
      ? Number(
          ctx.sql.one(["m"], "SELECT COALESCE(MAX(seq), 0) + 1 AS m FROM deliveries WHERE target_durable_id = ?", [
            targetDurableId,
          ])?.m ?? 1,
        )
      : Number(meta.next_seq)
  write(
    ctx,
    "INSERT INTO session_meta (durable_id, next_seq) VALUES (?, ?) ON CONFLICT(durable_id) DO UPDATE SET next_seq = excluded.next_seq",
    [targetDurableId, seq + 1],
  )
  return seq
}

export function insertDelivery(ctx: StoreContext, row: DeliveryRow): void {
  write(
    ctx,
    `INSERT INTO deliveries (${DELIVERY_COLUMNS.join(", ")}) VALUES (${DELIVERY_COLUMNS.map(() => "?").join(", ")})`,
    [
      row.delivery_id,
      row.target_durable_id,
      row.seq,
      row.sender,
      row.sender_turn,
      JSON.stringify(row.envelope),
      row.body,
      row.bytes,
      row.mode_requested,
      row.mode_effective,
      row.expected_turn_id,
      row.state,
      row.reason,
      row.admitted_by === null ? null : JSON.stringify(row.admitted_by),
      row.claimed_at,
      row.attempt,
      row.admission_kind,
      row.wait_kind,
      row.turn_epoch,
      row.root_id,
      row.hop,
      row.created_at,
      row.updated_at,
      row.expires_at,
      row.ledger_id ?? null,
      row.verbatim_text ?? null,
      row.verbatim_display_text ?? null,
      row.collapse_key ?? null,
      row.reserved_turn_epoch ?? null,
    ],
  )
}

function argsHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function storedReaderFloor(ctx: StoreContext): number | undefined {
  const tables = ctx.sql.one(
    ["n"],
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'gateway_meta'",
  )
  if (Number(tables?.n ?? 0) === 0) return undefined
  const found = ctx.sql.one(["value"], "SELECT value FROM gateway_meta WHERE key = ?", [GATEWAY_READER_FLOOR_KEY])
  // Fail closed on anything but a plain positive integer: "", " 14", "-1" or "1e1" is no floor (#14622 edge cases).
  const value = found?.value
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : undefined
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? Number(value) : undefined
}

/**
 * The store's schema version. A store newer than this binary stays usable when the binary that migrated it recorded a
 * reader floor this binary meets (#14382); otherwise, or with no floor recorded, it is refused typed.
 */
function schemaVersion(ctx: StoreContext): number {
  const version = Number(
    ctx.sql.one(["user_version"], "SELECT user_version FROM pragma_user_version()")?.user_version ?? 0,
  )
  if (version > GATEWAY_MIGRATIONS.length) {
    const floor = storedReaderFloor(ctx)
    if (floor === undefined || floor > GATEWAY_MIGRATIONS.length) {
      throw new GatewaySchemaVersionError(version, GATEWAY_MIGRATIONS.length)
    }
  }
  return version
}

function writeReaderFloor(ctx: StoreContext, version: number): void {
  write(
    ctx,
    "INSERT INTO gateway_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    [GATEWAY_READER_FLOOR_KEY, String(gatewayReaderFloor(version))],
  )
}

/**
 * Records this binary's reader floor on a store at exactly its schema that lacks it (one a binary from before the floor
 * migrated); a store already carrying it takes no write lock.
 */
async function recordReaderFloor(ctx: StoreContext): Promise<void> {
  const floor = gatewayReaderFloor(GATEWAY_MIGRATIONS.length)
  const current = () => schemaVersion(ctx) === GATEWAY_MIGRATIONS.length && storedReaderFloor(ctx) !== floor
  if (!current()) return
  await transaction(ctx, "migrate", () => {
    if (current()) writeReaderFloor(ctx, GATEWAY_MIGRATIONS.length)
  })
}

/**
 * An omob source build, or a run from TypeScript source no launcher started (a bare `bun test`), never moves the shared
 * agent dir's store forward (#14382): every released session on the device reads that store, and a schema only an
 * unreleased build knows would lock them out.
 */
function sourceBuildMigrationRefusal(ctx: StoreContext, version: number): GatewayMigrationError | undefined {
  if (!isDevBuildRuntime() && !isUnlaunchedSourceRun(import.meta.url)) return undefined
  const stores = [gatewayRootDirectory, gatewayDatabasePath]
  // The configured agent dir or its gateway dir or database linked into a shared one; or the file the worker actually
  // opened, compared by identity with each shared database wherever that database lives (#14622 review M9).
  const shared =
    isSharedAgentDir(ctx.config.agent_dir, { stores }) ||
    (ctx.databasePath !== undefined && isSharedStoreFile(ctx.databasePath, gatewayDatabasePath))
  if (!shared) return undefined
  return new GatewayMigrationError(
    version + 1,
    `a source build does not migrate a gateway store released sessions may share (the account's agent dir or its gateway store, or one whose account home cannot be read) from v${version} to v${GATEWAY_MIGRATIONS.length}; run it with OMO_CODING_AGENT_DIR set to an isolated agent dir`,
  )
}

/**
 * Applies pending migrations. A store that is already current takes no write lock (opening must
 * never wait behind another process's transaction); otherwise each step re-reads the version under
 * the lock, so two processes opening a fresh store at once apply every migration exactly once.
 */
export class GatewayMigrationError extends Error {
  readonly code = "gateway_migration_failed"
  constructor(
    readonly version: number,
    message: string,
  ) {
    super(message)
    this.name = "GatewayMigrationError"
  }
}

export async function migrate(ctx: StoreContext): Promise<void> {
  const opened = schemaVersion(ctx)
  if (opened < GATEWAY_MIGRATIONS.length) {
    const refusal = sourceBuildMigrationRefusal(ctx, opened)
    if (refusal !== undefined) throw refusal
  }
  for (;;) {
    const version = schemaVersion(ctx)
    if (version >= GATEWAY_MIGRATIONS.length) return await recordReaderFloor(ctx)
    // A CHECK-widening rebuild (v7 `bindings`, v15 `deliveries`) must run with foreign_keys OFF, which SQLite only
    // honors when the pragma is set OUTSIDE the transaction (a table drop would otherwise fire foreign-key actions from
    // extension tables referencing the rebuilt table). The pragma is restored to its prior value afterwards, and
    // foreign_key_check is verified from TypeScript before the bump commits.
    const rebuilt = GATEWAY_TABLE_REBUILDS.get(version)
    const needsForeignKeysOff = rebuilt !== undefined
    const priorForeignKeys = needsForeignKeysOff
      ? Number(ctx.sql.one(["foreign_keys"], "SELECT foreign_keys FROM pragma_foreign_keys")?.foreign_keys ?? 1)
      : 1
    if (needsForeignKeysOff) ctx.sql.exec("PRAGMA foreign_keys = OFF")
    try {
      await transaction(ctx, "migrate", () => {
        const current = schemaVersion(ctx)
        if (current !== version) return
        for (const statement of GATEWAY_MIGRATIONS[current]) ctx.sql.exec(statement)
        if (rebuilt !== undefined) {
          const violations = ctx.sql.all(["parent"], "SELECT parent FROM pragma_foreign_key_check")
          const introduced = violations.filter((row) => row.parent === rebuilt)
          if (introduced.length > 0) {
            throw new GatewayMigrationError(
              current + 1,
              `gateway schema ${current + 1} would leave a foreign-key violation referencing ${rebuilt}; staying at v${current}`,
            )
          }
        }
        ctx.sql.exec(`PRAGMA user_version = ${current + 1}`)
        // The floor commits with the version it belongs to, so no reader ever sees a raised version with a stale floor.
        writeReaderFloor(ctx, current + 1)
      })
    } finally {
      if (needsForeignKeysOff) ctx.sql.exec(`PRAGMA foreign_keys = ${priorForeignKeys === 0 ? "OFF" : "ON"}`)
    }
  }
}

type ReceiptRecord = {
  readonly args_hash: string
  readonly status: "prepared" | "completed" | "uncertain"
  readonly delivery_id: string | null
  readonly owner_instance: string
  readonly result: string | null
  readonly expires_at: number
}

function selectReceipt(ctx: StoreContext, principal: string, key: string): ReceiptRecord | undefined {
  const found = ctx.sql.one(
    ["args_hash", "status", "delivery_id", "owner_instance", "result", "expires_at"],
    "SELECT args_hash, status, delivery_id, owner_instance, result, expires_at FROM receipts WHERE principal = ? AND operation = 'deliver' AND idempotency_key = ?",
    [principal, key],
  )
  if (found === undefined) return undefined
  return {
    args_hash: String(found.args_hash),
    status: found.status as ReceiptRecord["status"],
    delivery_id: found.delivery_id === null ? null : String(found.delivery_id),
    owner_instance: String(found.owner_instance),
    result: found.result === null ? null : String(found.result),
    expires_at: Number(found.expires_at),
  }
}

type ReceiptRetry = Pick<EnqueueRequest, "now" | "sender_principal" | "endpoint_kind"> & {
  readonly receipt: Pick<EnqueueRequest["receipt"], "idempotency_key" | "args_hash">
}

/** How a retry under an existing delivery receipt is answered. */
function classifyReceipt(ctx: StoreContext, request: ReceiptRetry, receipt: ReceiptRecord): EnqueueOutcome {
  if (receipt.args_hash !== request.receipt.args_hash) {
    return refused("idempotency_conflict", "The idempotency key was already used with different arguments.")
  }
  if (receipt.status === "completed" && receipt.result !== null)
    return { kind: "replay", result: JSON.parse(receipt.result) }
  // The row is read before the owner: a decided row proves the outcome whoever began the receipt,
  // including this process when both of its receipt writes failed (the receipt then stays prepared).
  const row = receipt.delivery_id === null ? undefined : selectRow(ctx, receipt.delivery_id)
  // A follow-up a live receiver holds behind the question it waits on is decided too: the receiver named the wait (#15871).
  const decided =
    row !== undefined &&
    (row.state === "admitted" ||
      row.state === "applied" ||
      row.state === "refused" ||
      (row.state === "queued" && row.wait_kind != null))
  if (receipt.status === "prepared" && !decided && receipt.owner_instance === ctx.config.instance_id) {
    return refused("idempotency_in_progress", "The same delivery is already in progress.")
  }
  if (receipt.status === "prepared" && decided) {
    // Lost ACK with proof: the target's row records the admission outcome, so the stored result
    // is rebuilt from it and the receipt completes - never a second send.
    const result = { ...resultFromRow(row, queuePosition(ctx, row), request.endpoint_kind, true, false) }
    write(
      ctx,
      "UPDATE receipts SET status = 'completed', result = ?, updated_at = ? WHERE principal = ? AND operation = 'deliver' AND idempotency_key = ?",
      [JSON.stringify(result), request.now, request.sender_principal, request.receipt.idempotency_key],
    )
    return { kind: "replay", result }
  }
  if (receipt.status === "prepared") {
    write(
      ctx,
      "UPDATE receipts SET status = 'uncertain', error_note = ?, updated_at = ? WHERE principal = ? AND operation = 'deliver' AND idempotency_key = ?",
      [
        "the sender lost the acknowledgement before the target admitted the delivery",
        request.now,
        request.sender_principal,
        request.receipt.idempotency_key,
      ],
    )
  }
  return refused(
    "idempotency_uncertain",
    "The earlier delivery may or may not reach the target; it is never sent twice.",
    {
      delivery_id: receipt.delivery_id,
      state: row?.state ?? null,
    },
  )
}

type CausalPlacement = {
  readonly root_id: string
  readonly hop: number
  readonly via: readonly string[]
  readonly new_root: boolean
}

function placeCausally(ctx: StoreContext, request: EnqueueRequest): CausalPlacement | StoreRefusal {
  let placement: CausalPlacement
  // The engine names a consumed delivery by its ledger key, so a row taken in from another device is found by that too.
  const cause =
    request.cause_delivery_id === null
      ? undefined
      : selectRows(ctx, "delivery_id = ? OR ledger_id = ?", [request.cause_delivery_id, request.cause_delivery_id])[0]
  if (cause !== undefined) {
    // The cause is the delivery whose message the sender's model consumed (runtime context, never a
    // model), so a row still `admitting` is one the runtime took but could not record yet (its outcome
    // write gave up at the lock-wait bound): the chain continues rather than refusing the send.
    if (
      cause.target_durable_id !== request.sender_node ||
      (cause.state !== "admitting" && cause.state !== "admitted" && cause.state !== "applied")
    ) {
      return refused("invalid_arguments", "The delivery this send continues is not one the sender received.", {
        guard: "unknown_cause",
      })
    }
    // `via` names only the session that sent this hop: with no hop cap a stored path would grow with every hop
    // (one id per row, quadratic in total), while `hop` already carries the chain's count.
    placement = {
      root_id: cause.root_id,
      hop: Math.max(cause.hop, request.inbound_hop ?? 0) + 1,
      via: [request.sender_node],
      new_root: false,
    }
  } else {
    // No cause, or a cause no row here holds (a delivery another device sent, decision 0027 section 3): the chain starts a
    // new root and keeps counting from its hop (K8). Nothing here asks where the delivery came from.
    placement = {
      root_id: `root-${randomUUID()}`,
      hop: (request.inbound_hop ?? 0) + 1,
      via: [request.sender_node],
      new_root: true,
    }
  }
  if (request.claimed_root_id !== null && request.claimed_root_id !== placement.root_id) {
    return refused(
      "invalid_arguments",
      "The causal root is derived by the gateway and cannot be chosen by the caller.",
      { guard: "forged_root" },
    )
  }
  if (request.target_durable_id === request.sender_node) {
    return refused("loop_detected", "A session cannot deliver to itself through the gateway.", { guard: "self_send" })
  }
  // K8: a chain has no count limit unless the user sets one, and A->B->A is allowed. An expired root is
  // bookkeeping only: the chain goes on under a fresh root and keeps its hop count.
  if (!placement.new_root) {
    const root = ctx.sql.one(["expires_at"], "SELECT expires_at FROM causal_roots WHERE root_id = ?", [
      placement.root_id,
    ])
    if (root === undefined || Number(root.expires_at) <= request.now)
      placement = { ...placement, root_id: `root-${randomUUID()}`, new_root: true }
  }
  return placement
}

function takePairToken(
  ctx: StoreContext,
  request: Pick<EnqueueRequest, "rate_principal" | "sender_principal" | "target_durable_id" | "now">,
): StoreRefusal | undefined {
  const sender = request.rate_principal ?? request.sender_principal
  const bucket = ctx.sql.one(
    ["tokens", "updated_at"],
    "SELECT tokens, updated_at FROM rate_buckets WHERE sender = ? AND target_durable_id = ?",
    [sender, request.target_durable_id],
  )
  const tokens =
    bucket === undefined
      ? PAIR_BUCKET_BURST
      : Math.min(
          PAIR_BUCKET_BURST,
          Number(bucket.tokens) + Math.max(0, request.now - Number(bucket.updated_at)) / PAIR_BUCKET_REFILL_MS,
        )
  // An empty bucket means the sender spent at least the whole burst on this target within the time the bucket takes to
  // refill from empty: that is the burst the refusal reports, measured from the bucket it read.
  if (tokens < 1) {
    const windowMs = PAIR_BUCKET_BURST * PAIR_BUCKET_REFILL_MS
    return refused(
      "pair_loop_guard",
      pairLoopGuardMessage(sender, request.target_durable_id, PAIR_BUCKET_BURST, windowMs),
      {
        guard: "pair_loop",
        burst: PAIR_BUCKET_BURST,
        window_ms: windowMs,
        retry_after_ms: Math.ceil((1 - tokens) * PAIR_BUCKET_REFILL_MS),
      },
    )
  }
  write(
    ctx,
    "INSERT INTO rate_buckets (sender, target_durable_id, tokens, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(sender, target_durable_id) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at",
    [sender, request.target_durable_id, tokens - 1, request.now],
  )
  return undefined
}

/** What only the intake adds to an enqueue: the row's ledger fields, and the answer its receipt completes with in the same commit. */
export type IntakeFields = {
  readonly ledger_id: string
  readonly verbatim_text: string
  readonly verbatim_display_text: string
  readonly answer: (row: DeliveryRow, queuePosition: number) => unknown
  /**
   * The answer for a ledger id a row already holds (its receipt expired): read inside the transaction, right after the
   * receipt check and before the backlog, placement and budget checks, so a repeat is never refused for capacity.
   */
  readonly existing: (row: DeliveryRow, queuePosition: number) => EnqueueOutcome
}

export async function enqueue(
  ctx: StoreContext,
  request: EnqueueRequest,
  intakeFields?: IntakeFields,
): Promise<EnqueueOutcome> {
  if (!isProvenance(request.provenance)) return refused("invalid_arguments", "Delivery provenance is required.")
  if (!DURABLE_ID_PATTERN.test(request.target_durable_id) || !DURABLE_ID_PATTERN.test(request.delivery_id)) {
    return refused("invalid_arguments", "The target session id is not a durable session id.")
  }
  const deadClaims = await expiredDeadClaims(ctx, request.target_durable_id, request.now)
  if (!(await beginImmediate(ctx, "enqueue", false))) return { kind: "busy" }
  let marker: string | null = null
  let committed = false
  const effectsAtStart = ctx.afterCommit?.length ?? 0
  const commitSql = ctx.afterCommit === undefined ? "COMMIT" : "RELEASE gateway_enqueue"
  try {
    const cleared = deleteExpiredReceipt(
      ctx,
      { principal: request.sender_principal, operation: "deliver", idempotency_key: request.receipt.idempotency_key },
      request.now,
    )
    const receipt = selectReceipt(ctx, request.sender_principal, request.receipt.idempotency_key)
    if (receipt !== undefined) {
      const outcome = classifyReceipt(ctx, request, receipt)
      ctx.sql.exec(commitSql)
      committed = true
      return outcome
    }
    const held = intakeFields === undefined ? [] : selectRows(ctx, "ledger_id = ?", [intakeFields.ledger_id])
    const heldRow = held[0]
    if (intakeFields !== undefined && heldRow !== undefined) {
      const outcome = intakeFields.existing(heldRow, queuePosition(ctx, heldRow))
      ctx.sql.exec(commitSql)
      committed = true
      return outcome
    }
    // Expired queued rows of this target are refused first, so neither a collapse nor the cap counts them (#14466).
    const expired = refuseExpiredQueued(ctx, request.now, RETENTION_SWEEP_BATCH, request.target_durable_id)
    const collapse = collapseEarlier(ctx, request)
    if (collapse.absorbing !== undefined) {
      // The absorbed send keeps its own receipt, which the engine completes: a retry under its key replays this answer.
      insertReceipt(ctx, request, collapse.absorbing.delivery_id, undefined)
      const outcome: EnqueueOutcome = {
        kind: "collapsed",
        row: collapse.absorbing,
        queue_position: queuePosition(ctx, collapse.absorbing),
      }
      ctx.sql.exec(commitSql)
      committed = true
      for (const gone of expired) unlinkMarker(ctx, gone.target_durable_id, gone.delivery_id)
      return outcome
    }
    const bytes = Buffer.byteLength(request.body)
    const full = backlogRefusal(ctx, {
      target: request.target_durable_id,
      mode: request.mode,
      bytes,
      now: request.now,
      deadClaims,
      targetRunning: request.endpoint_kind !== null,
    })
    if (full !== undefined) {
      rollbackQuietly(ctx)
      return full
    }
    const placement = placeCausally(ctx, request)
    if ("kind" in placement) {
      rollbackQuietly(ctx)
      return placement
    }
    const budget = takePairToken(ctx, request)
    if (budget !== undefined) {
      rollbackQuietly(ctx)
      return budget
    }
    if (placement.new_root) {
      write(ctx, "INSERT INTO causal_roots (root_id, origin_principal, created_at, expires_at) VALUES (?, ?, ?, ?)", [
        placement.root_id,
        request.sender_principal,
        request.now,
        request.now + ROOT_LIFETIME_MS,
      ])
    }
    const row: DeliveryRow = {
      delivery_id: request.delivery_id,
      target_durable_id: request.target_durable_id,
      seq: allocateSeq(ctx, request.target_durable_id),
      sender: request.sender_principal,
      sender_turn: request.sender_turn,
      envelope: {
        provenance: request.provenance,
        origin: request.origin,
        actor: request.actor,
        via: placement.via,
        root_id: placement.root_id,
        hop: placement.hop,
        delivery_id: request.delivery_id,
        ...(request.authority === undefined ? {} : { authority: request.authority }),
        ...(request.notice === undefined ? {} : { notice: request.notice }),
      },
      body: request.body,
      bytes,
      mode_requested: request.mode,
      mode_effective: null,
      expected_turn_id: request.expected_turn_id,
      state: "queued",
      reason: null,
      admitted_by: null,
      claimed_at: null,
      attempt: 0,
      admission_kind: null,
      wait_kind: null,
      turn_epoch: null,
      root_id: placement.root_id,
      hop: placement.hop,
      created_at: request.now,
      updated_at: request.now,
      expires_at: request.now + QUEUED_TTL_MS,
      ledger_id: intakeFields?.ledger_id ?? null,
      verbatim_text: intakeFields?.verbatim_text ?? null,
      verbatim_display_text: intakeFields?.verbatim_display_text ?? null,
      collapse_key: request.collapse_key ?? null,
      reserved_turn_epoch: request.mode === "follow_up" ? reserveTurn(ctx, request.target_durable_id) : null,
    }
    insertDelivery(ctx, row)
    const position = queuePosition(ctx, row)
    insertReceipt(ctx, request, row.delivery_id, intakeFields?.answer(row, position))
    marker = createMarker(ctx, row.target_durable_id, row.delivery_id, false)
    sweepRetentionIfDue(ctx, request.now, cleared)
    if (ctx.afterCommit === undefined) await ctx.hook("beforeDbCommit")
    ctx.sql.exec(commitSql)
    committed = true
    // Markers of rows this enqueue refused (expired, superseded) go only once those refusals committed: a later refusal
    // in this enqueue rolls them back to queued, and a queued row always keeps its wake (a receiver's reconcile removes a
    // marker left behind).
    for (const gone of expired) unlinkMarker(ctx, gone.target_durable_id, gone.delivery_id)
    for (const id of collapse.superseded) unlinkMarker(ctx, request.target_durable_id, id)
    if (ctx.afterCommit === undefined) await ctx.hook("afterDbCommit")
    return { kind: "inserted", row, queue_position: position }
  } catch (error) {
    if (!committed) {
      rollbackQuietly(ctx)
      if (ctx.afterCommit !== undefined) ctx.afterCommit.length = effectsAtStart
      if (marker !== null) rmSync(marker, { force: true })
    }
    throw error
  }
}

/**
 * A delivery under a collapse key replaces its sender's earlier undelivered one under that key (#14428): a row still
 * waiting in the gateway is refused `superseded`; a row the session's runtime already took absorbs the repeat (the
 * runtime cannot give it back), so one key never leaves more than one undelivered message.
 */
function collapseEarlier(
  ctx: StoreContext,
  request: EnqueueRequest,
): { readonly absorbing?: DeliveryRow; readonly superseded: readonly string[] } {
  if (request.collapse_key === undefined) return { superseded: [] }
  const earlier = selectRows(
    ctx,
    `target_durable_id = ? AND sender = ? AND collapse_key = ? AND state IN ${OPEN_STATES}`,
    [request.target_durable_id, request.sender_principal, request.collapse_key],
    "seq",
  )
  const taken = earlier.find((row) => row.state !== "queued")
  if (taken !== undefined) return { absorbing: taken, superseded: [] }
  for (const row of earlier) {
    transition(ctx, row, "refused", request.now, { reason: "superseded" })
    // A retry of the superseded send replays its refusal, not the queued answer it got when it was sent.
    const refusedRow = selectRow(ctx, row.delivery_id) as DeliveryRow
    write(
      ctx,
      "UPDATE receipts SET status = 'completed', result = ?, updated_at = ? WHERE operation = 'deliver' AND delivery_id = ?",
      [JSON.stringify(resultFromRow(refusedRow, 0, null, true, false)), request.now, row.delivery_id],
    )
  }
  return { superseded: earlier.map((row) => row.delivery_id) }
}

function insertReceipt(ctx: StoreContext, request: EnqueueRequest, deliveryId: string, answer: unknown): void {
  write(
    ctx,
    "INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, result, created_at, updated_at, expires_at) VALUES (?, 'deliver', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      request.sender_principal,
      request.receipt.idempotency_key,
      request.receipt.args_hash,
      answer === undefined ? "prepared" : "completed",
      deliveryId,
      ctx.config.instance_id,
      answer === undefined ? null : JSON.stringify(answer),
      request.now,
      request.now,
      request.now + GATEWAY_RECEIPT_RETENTION_MS,
    ],
  )
}

function transcriptText(sessionPath: string | null, cache: Map<string, string>): string {
  if (sessionPath === null) return ""
  let text = cache.get(sessionPath)
  if (text === undefined) {
    try {
      text = readFileSync(sessionPath, "utf8")
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
      text = ""
    }
    cache.set(sessionPath, text)
  }
  return text
}

/**
 * When each host generation last handed this session file to another runtime: senpi's
 * `release_session` appends a `custom` entry `session_released { host_instance, released_at }`
 * before it tears the runtime down, and that runtime writes nothing afterwards. Keyed by
 * `host_instance` (the same id the host stamps into every session's `pi.sessionContext`), so a
 * release lets go only the claims of the runtime that released, never a concurrent one's.
 */
function releasesByRuntime(sessionPath: string | null, cache: Map<string, string>): ReadonlyMap<string, number> {
  const latest = new Map<string, number>()
  for (const line of transcriptText(sessionPath, cache).split("\n")) {
    if (!line.includes(SESSION_RELEASED_ENTRY_TYPE)) continue
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    const record = entry as {
      type?: unknown
      customType?: unknown
      data?: { host_instance?: unknown; released_at?: unknown }
    }
    if (record.type !== "custom" || record.customType !== SESSION_RELEASED_ENTRY_TYPE) continue
    const instance = record.data?.host_instance
    const at = typeof record.data?.released_at === "string" ? Date.parse(record.data.released_at) : Number.NaN
    if (typeof instance !== "string" || instance.length === 0 || !Number.isFinite(at)) continue
    latest.set(instance, Math.max(at, latest.get(instance) ?? at))
  }
  return latest
}

function releasedByClaimant(
  claimant: ProcessIdentity,
  claimedAt: number | null,
  releases: () => ReadonlyMap<string, number>,
): boolean {
  if (claimant.runtime_instance === null || claimedAt === null) return false
  const releasedAt = releases().get(claimant.runtime_instance)
  return releasedAt !== undefined && claimedAt <= releasedAt
}

function sessionHasToken(sessionPath: string | null, deliveryId: string, cache: Map<string, string>): boolean {
  for (const line of transcriptText(sessionPath, cache).split("\n")) {
    if (!line.includes(deliveryId)) continue
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof entry !== "object" || entry === null) continue
    const record = entry as { type?: unknown; customType?: unknown; details?: { delivery_id?: unknown } }
    if (
      record.type === "custom_message" &&
      record.customType === SESSION_CONTROL_DELIVERY_TYPE &&
      record.details?.delivery_id === deliveryId
    )
      return true
  }
  return false
}

/**
 * Rows of `target` past their TTL that a runtime took and then died holding. No process can still write them, so they
 * do not count against the target's backlog; the target's own `reconcile` settles each one (applied or expired) when it
 * runs again. Read before the write lock because judging a claimant may run `ps`; the claim fingerprint lets the
 * count notice a row reclaimed in between.
 */
async function expiredDeadClaims(ctx: StoreContext, target: string, now: number): Promise<ReadonlyMap<string, string>> {
  const found = new Map<string, string>()
  const dead = new Map<string, boolean>()
  for (const row of selectRows(
    ctx,
    "target_durable_id = ? AND state IN ('admitting', 'admitted') AND admitted_by IS NOT NULL AND expires_at <= ?",
    [target, now],
  )) {
    if (row.admitted_by === null) continue
    const key = JSON.stringify(row.admitted_by)
    let verdict = dead.get(key)
    if (verdict === undefined) {
      verdict = await isClaimantDead(row.admitted_by)
      dead.set(key, verdict)
    }
    if (verdict) found.set(row.delivery_id, claimFingerprint(row))
  }
  return found
}

/** What still counts against a target's cap, and when its oldest queued row expires and frees a slot without the target. */

/**
 * Settles queued rows past their TTL as `refused`/`expired` without the target's drain, at most `limit` of them (of
 * `target` only when given). An intake row (`ledger_id` set) is left to the target's `reconcile`, which first checks
 * whether the same delivery already reached the transcript live and then settles it `applied`. Answers what it refused;
 * the caller unlinks their inbox markers once its transaction commits, so a rolled-back call leaves every marker in place.
 */
export function refuseExpiredQueued(
  ctx: StoreContext,
  now: number,
  limit: number,
  target?: string,
): { readonly delivery_id: string; readonly target_durable_id: string }[] {
  const rows = ctx.sql
    .all(
      ["delivery_id", "target_durable_id"],
      `SELECT delivery_id, target_durable_id FROM deliveries WHERE state = 'queued' AND ledger_id IS NULL AND expires_at <= ?${target === undefined ? "" : " AND target_durable_id = ?"} LIMIT ?`,
      target === undefined ? [now, limit] : [now, target, limit],
    )
    .map((row) => ({ delivery_id: String(row.delivery_id), target_durable_id: String(row.target_durable_id) }))
  for (const row of rows)
    write(
      ctx,
      "UPDATE deliveries SET state = 'refused', reason = 'expired', updated_at = ? WHERE delivery_id = ? AND state = 'queued'",
      [now, row.delivery_id],
    )
  return rows
}

/**
 * The claims a sweep tends (#14558): whether any delivery is claimed at all, and the targets (at most a batch) holding
 * a claim past its TTL. A claim its runtime died holding settles only through the target's `reconcile`, and nothing
 * runs that for a target nobody opens, so the carrier's sweep runs it for these targets.
 */
export function openClaims(
  ctx: StoreContext,
  now: number,
): { readonly open: boolean; readonly expired_targets: readonly string[] } {
  const open =
    ctx.sql.one(["n"], "SELECT 1 AS n FROM deliveries WHERE state IN ('admitting', 'admitted') LIMIT 1", []) !==
    undefined
  if (!open) return { open, expired_targets: [] }
  const expired = ctx.sql
    .all(
      ["target_durable_id"],
      "SELECT DISTINCT target_durable_id FROM deliveries WHERE state IN ('admitting', 'admitted') AND admitted_by IS NOT NULL AND expires_at <= ? LIMIT ?",
      [now, RETENTION_SWEEP_BATCH],
    )
    .map((row) => String(row.target_durable_id))
  return { open, expired_targets: expired }
}

export function claimFingerprint(row: DeliveryRow): string {
  return `${JSON.stringify(row.admitted_by)}#${row.attempt}`
}

// A requeued row drops the cap its last admission stored in `reason` (see storedEngineTurnCap); SQLite reads the old
// admission_kind on the right-hand side, so the CASE sees the row as it was.
const CLEARED_CLAIM =
  "admitted_by = NULL, claimed_at = NULL, mode_effective = NULL, admission_kind = NULL, wait_kind = NULL, turn_epoch = NULL, reason = CASE WHEN admission_kind = 'held' THEN NULL ELSE reason END"

function transition(
  ctx: StoreContext,
  row: DeliveryRow,
  to: DeliveryState,
  now: number,
  extra: { readonly reason?: RefusalReason } = {},
): void {
  if (to === "queued") {
    write(ctx, `UPDATE deliveries SET state = 'queued', ${CLEARED_CLAIM}, updated_at = ? WHERE delivery_id = ?`, [
      now,
      row.delivery_id,
    ])
    return
  }
  if (to === "refused") {
    write(ctx, "UPDATE deliveries SET state = 'refused', reason = ?, updated_at = ? WHERE delivery_id = ?", [
      extra.reason ?? null,
      now,
      row.delivery_id,
    ])
    return
  }
  write(ctx, "UPDATE deliveries SET state = ?, updated_at = ? WHERE delivery_id = ?", [to, now, row.delivery_id])
  if (to === "applied") {
    write(ctx, "UPDATE session_meta SET applied_seq = MAX(applied_seq, ?) WHERE durable_id = ?", [
      row.seq,
      row.target_durable_id,
    ])
  }
}

/** The caller holds the write lock; unresolved claims never expire by time alone. */
function currentReceiptOutcome(ctx: StoreContext, row: DeliveryRow | undefined, now: number): ReceiptOutcome {
  if (row === undefined) return { kind: "outcome_unavailable" }
  switch (row.state) {
    case "applied":
    case "admitted":
      return { kind: row.state }
    case "admitting":
    case "uncertain":
      return { kind: "outcome_unavailable" }
    case "refused":
      switch (row.reason) {
        case "expired":
        case "target_closed":
        case "target_retired":
        case "turn_conflict":
        case "not_steerable":
          return { kind: "refused", reason: row.reason }
        default:
          return { kind: "outcome_unavailable" }
      }
    case "queued":
      if (row.expires_at > now) return { kind: "pending" }
      // A local message cannot reach an engine without a claim. If a previous claim existed,
      // only reconciliation with its application evidence can establish non-delivery.
      if (row.attempt !== 0 || row.admitted_by !== null) return { kind: "outcome_unavailable" }
      transition(ctx, row, "refused", now, { reason: "expired" })
      unlinkMarker(ctx, row.target_durable_id, row.delivery_id)
      return { kind: "refused", reason: "expired" }
  }
}

export type ReceiptOutcomeRequest = {
  readonly now: number
  /** Authenticated principal, never the session claimed in a relayed message body. */
  readonly principal: string
  readonly delivery_id: string
  readonly target_durable_id: string
  /** Receiver-owned path resolved by the local consumer; never a wire field. */
  readonly session_path?: string
}

/** Bounded refusal-only candidates. A claim below, after authorization, owns each notice once. */
export function refusalNotices(ctx: StoreContext, now: number): readonly RefusalNotice[] {
  const rows = ctx.sql
    .all(
      DELIVERY_COLUMNS,
      `SELECT ${DELIVERY_COLUMNS.join(", ")} FROM deliveries WHERE state = 'refused' AND reason IN ('expired', 'not_steerable', 'turn_conflict', 'target_closed', 'target_retired') AND ledger_id IS NOT NULL AND updated_at > ? AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.operation = 'outcome_notice' AND r.delivery_id = deliveries.delivery_id) ORDER BY updated_at LIMIT 32`,
      [now - GATEWAY_RECEIPT_RETENTION_MS],
    )
    .map(rowFrom)
  return rows.flatMap((row) => {
    const outcome = currentReceiptOutcome(ctx, row, now)
    if (outcome.kind !== "refused" || !row.sender.startsWith("device:") || !("session" in row.envelope.origin))
      return []
    const prefix = `${row.sender}/`
    if (!row.ledger_id?.startsWith(prefix)) return []
    return [
      {
        row_id: row.delivery_id,
        delivery_id: row.ledger_id.slice(prefix.length),
        device: row.sender.slice("device:".length),
        session: row.envelope.origin.session,
        target_durable_id: row.target_durable_id,
        reason: outcome.reason,
      },
    ]
  })
}

/** Uses the existing durable pair bucket and receipt retention; a lost notice is repaired by query. */
export async function claimRefusalNotice(
  ctx: StoreContext,
  request: { readonly now: number; readonly notice: RefusalNotice; readonly suppress?: boolean },
): Promise<boolean> {
  return await transaction(ctx, "claim_outcome_notice", () => {
    const n = request.notice
    const row = selectRow(ctx, n.row_id)
    if (
      row === undefined ||
      row.state !== "refused" ||
      row.reason !== n.reason ||
      row.sender !== `device:${n.device}` ||
      row.ledger_id !== `device:${n.device}/${n.delivery_id}` ||
      row.target_durable_id !== n.target_durable_id ||
      !("session" in row.envelope.origin) ||
      row.envelope.origin.session !== n.session
    )
      return false
    const key = `outcome-notice:${n.device}`
    if (
      ctx.sql.one(
        ["delivery_id"],
        "SELECT delivery_id FROM receipts WHERE principal = ? AND operation = 'outcome_notice' AND idempotency_key = ?",
        [key, n.row_id],
      ) !== undefined
    )
      return false
    if (
      !request.suppress &&
      takePairToken(ctx, { now: request.now, sender_principal: "outcome-notice", target_durable_id: n.device }) !==
        undefined
    )
      return false
    write(
      ctx,
      "INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, created_at, updated_at, expires_at) VALUES (?, 'outcome_notice', ?, ?, 'completed', ?, ?, ?, ?, ?)",
      [
        key,
        n.row_id,
        n.reason,
        n.row_id,
        ctx.config.instance_id,
        request.now,
        request.now,
        request.now + GATEWAY_RECEIPT_RETENTION_MS,
      ],
    )
    return true
  })
}

/** Query-only. It writes no receipt, admission, marker, or wake, even after retention. */
export async function receiptOutcome(
  ctx: StoreContext,
  request: ReceiptOutcomeRequest,
  transcripts: Map<string, string> = new Map(),
): Promise<ReceiptOutcome> {
  const key = request.principal.startsWith("device:")
    ? `${request.principal}/${request.delivery_id}`
    : request.delivery_id
  const find = () =>
    selectRows(ctx, "sender = ? AND target_durable_id = ? AND (delivery_id = ? OR ledger_id = ?)", [
      request.principal,
      request.target_durable_id,
      key,
      key,
    ])[0]
  const before = find()
  if (before === undefined) {
    // A live RPC admission bypasses intake. Its engine-stamped, device-scoped transcript ID is
    // still authoritative application evidence; absence proves neither expiry nor admission.
    if (request.principal.startsWith("device:") && request.session_path !== undefined) {
      try {
        if (sessionHasToken(request.session_path, key, transcripts)) return { kind: "applied" }
      } catch {
        return { kind: "outcome_unavailable" }
      }
    }
    return { kind: "outcome_unavailable" }
  }
  const remember = (row: DeliveryRow, outcome: ReceiptOutcome): ReceiptOutcome => {
    if (!request.principal.startsWith("session:")) return outcome
    write(
      ctx,
      "UPDATE receipts SET result = json_set(result, '$.outcome', json(?)), updated_at = ? WHERE principal = ? AND operation = 'deliver' AND delivery_id = ? AND status = 'completed' AND expires_at > ? AND json_extract(result, '$.kind') = 'ok' AND COALESCE(json_extract(result, '$.outcome'), '') != ?",
      [JSON.stringify(outcome), request.now, request.principal, row.delivery_id, request.now, JSON.stringify(outcome)],
    )
    return outcome
  }
  // A terminal fact needs no filesystem observation and is immutable.
  if (before.state === "applied" || before.state === "refused")
    return await transaction(ctx, "receipt_outcome", () => {
      const row = find()
      return row === undefined
        ? { kind: "outcome_unavailable" }
        : remember(row, currentReceiptOutcome(ctx, row, request.now))
    })
  const paths =
    request.session_path === undefined
      ? findDiskSessions(join(ctx.config.agent_dir, "sessions"), before.target_durable_id, { id_only: true })
      : [{ session_path: request.session_path }]
  let written = false
  if (paths.length === 1) {
    try {
      written = sessionHasToken(paths[0]?.session_path ?? null, engineKey(before), transcripts)
    } catch {
      return { kind: "outcome_unavailable" }
    }
  }
  return await transaction(ctx, "receipt_outcome", () => {
    const row = find()
    if (row === undefined) return { kind: "outcome_unavailable" }
    if (row.state === "applied" || row.state === "refused")
      return remember(row, currentReceiptOutcome(ctx, row, request.now))
    if (row.state !== before.state || claimFingerprint(row) !== claimFingerprint(before))
      return { kind: "outcome_unavailable" }
    if (written) {
      transition(ctx, row, "applied", request.now)
      unlinkMarker(ctx, row.target_durable_id, row.delivery_id)
      return remember(row, { kind: "applied" })
    }
    return remember(row, currentReceiptOutcome(ctx, row, request.now))
  })
}

/**
 * `receiptOutcome` for several deliveries of one session, reading its transcript once (#15241 review L2): the holder's
 * deadline settlement asks this for every expired intake row of a session, as the drain's reconcile pass shares one
 * transcript read for its rows.
 */
export async function receiptOutcomes(
  ctx: StoreContext,
  requests: readonly ReceiptOutcomeRequest[],
): Promise<readonly ReceiptOutcome[]> {
  const transcripts = new Map<string, string>()
  const outcomes: ReceiptOutcome[] = []
  for (const request of requests) outcomes.push(await receiptOutcome(ctx, request, transcripts))
  return outcomes
}

/**
 * Receiver barrier pass. Claimant liveness and the transcript are read BEFORE the lock (both can
 * be slow), then applied under `BEGIN IMMEDIATE` only to rows whose claim is still the one that
 * was judged. Only state changes are written, so a pass that finds nothing new writes nothing.
 *
 * A claim whose claimant is gone (dead, or the runtime that released the session) is let go: applied when the
 * transcript holds it, queued again while its TTL lasts, and refused `expired` past it, so a delivery a dead host held
 * is never handed to the session long after its sender stopped waiting (#14558). A caller that runs no runtime for the
 * target (`self: null`, the carrier before it opens a session) lets go only those claims, so a claim nobody can
 * finish never keeps a session from being opened for it (#15674).
 */
export async function reconcile(ctx: StoreContext, request: ReconcileRequest): Promise<ReconcileOutcome> {
  const target = request.target_durable_id
  const own = (row: DeliveryRow): boolean =>
    row.admitted_by !== null && request.self !== null && sameProcess(row.admitted_by, request.self)
  const verdicts = new Map<string, { readonly fingerprint: string; readonly to: DeliveryState | "dual" | "expired" }>()
  const transcripts = new Map<string, string>()
  const deadClaimants = new Map<string, boolean>()
  let releases: ReadonlyMap<string, number> | undefined
  const releaseIndex = (): ReadonlyMap<string, number> => {
    releases ??= releasesByRuntime(request.session_path, transcripts)
    return releases
  }
  for (const row of selectRows(ctx, "target_durable_id = ? AND state IN ('admitting', 'admitted')", [target])) {
    if (row.admitted_by === null || own(row)) continue
    const key = JSON.stringify(row.admitted_by)
    let dead = deadClaimants.get(key)
    if (dead === undefined) {
      dead = await isClaimantDead(row.admitted_by)
      deadClaimants.set(key, dead)
    }
    const letGo = dead || releasedByClaimant(row.admitted_by, row.claimed_at, releaseIndex)
    const to = !letGo
      ? "dual"
      : sessionHasToken(request.session_path, engineKey(row), transcripts)
        ? "applied"
        : row.expires_at <= request.now
          ? "expired"
          : "queued"
    verdicts.set(row.delivery_id, { fingerprint: claimFingerprint(row), to })
  }
  // A row taken in from another device may already be in the transcript under its ledger key: the same delivery reached
  // the session live (design 5.7, A2.15). It is settled applied before any claim, so the drain never admits it twice.
  const alreadyWritten = new Set<string>()
  for (const row of selectRows(ctx, "target_durable_id = ? AND state = 'queued' AND ledger_id IS NOT NULL", [target])) {
    if (sessionHasToken(request.session_path, engineKey(row), transcripts)) alreadyWritten.add(row.delivery_id)
  }

  if (ctx.config.test_hooks.announceBarrier === true) ctx.emit({ kind: "barrier", op: "reconcile" })
  return await transaction(ctx, "reconcile", () => {
    const pending = new Set(request.ledger.pending)
    const emitted = new Set(request.ledger.emitted)
    const transitions: { delivery_id: string; from: DeliveryState; to: DeliveryState }[] = []
    const dual: string[] = []
    for (const row of selectRows(ctx, `target_durable_id = ? AND state IN ${OPEN_STATES}`, [target], "seq")) {
      let to: DeliveryState = row.state
      if (row.state === "queued") {
        if (row.ledger_id != null && (alreadyWritten.has(row.delivery_id) || emitted.has(row.ledger_id))) {
          transition(ctx, row, "applied", request.now)
          transitions.push({ delivery_id: row.delivery_id, from: row.state, to: "applied" })
        } else if (row.expires_at <= request.now) {
          transition(ctx, row, "refused", request.now, { reason: "expired" })
          transitions.push({ delivery_id: row.delivery_id, from: row.state, to: "refused" })
        }
        continue
      }
      if (own(row)) {
        const key = engineKey(row)
        to = emitted.has(key) ? "applied" : pending.has(key) ? "admitted" : "queued"
      } else if (row.admitted_by === null) {
        to = "queued"
      } else {
        const verdict = verdicts.get(row.delivery_id)
        if (verdict === undefined || verdict.fingerprint !== claimFingerprint(row) || verdict.to === "dual") {
          dual.push(row.delivery_id)
          continue
        }
        if (verdict.to === "expired") {
          transition(ctx, row, "refused", request.now, { reason: "expired" })
          transitions.push({ delivery_id: row.delivery_id, from: row.state, to: "refused" })
          continue
        }
        to = verdict.to
      }
      if (to === row.state) continue
      transition(ctx, row, to, request.now)
      transitions.push({ delivery_id: row.delivery_id, from: row.state, to })
    }
    for (const name of markerNames(ctx, target)) {
      const state = ctx.sql.one(["state"], "SELECT state FROM deliveries WHERE delivery_id = ?", [name])?.state
      if (state !== "queued") unlinkMarker(ctx, target, name)
    }
    if ((request.turn_epoch ?? 0) > 0) write(ctx, NOTE_TURN_ISSUED_SQL, [target, target, request.turn_epoch ?? 0])
    const queued = selectRows(ctx, "target_durable_id = ? AND state = 'queued'", [target], "seq")
    return { queued, transitions, dual_runtime: dual, ...turnFloor(ctx, target) }
  })
}

export async function claim(ctx: StoreContext, request: ClaimRequest): Promise<ClaimOutcome> {
  return await transaction(ctx, "claim", (): ClaimOutcome => {
    const row = selectRow(ctx, request.delivery_id)
    if (row === undefined || row.state !== "queued") return { kind: "lost", state: row?.state ?? null }
    if (row.expires_at <= request.now) {
      transition(ctx, row, "refused", request.now, { reason: "expired" })
      unlinkMarker(ctx, row.target_durable_id, row.delivery_id)
      return { kind: "lost", state: "refused" }
    }
    write(
      ctx,
      "UPDATE deliveries SET state = 'admitting', admitted_by = ?, claimed_at = ?, attempt = attempt + 1, mode_effective = ?, updated_at = ? WHERE delivery_id = ? AND state = 'queued'",
      [JSON.stringify(request.self), request.now, request.lane, request.now, request.delivery_id],
    )
    unlinkMarker(ctx, row.target_durable_id, row.delivery_id)
    return { kind: "claimed", row: selectRow(ctx, request.delivery_id) as DeliveryRow }
  })
}

export async function recordOutcome(ctx: StoreContext, request: RecordOutcomeRequest): Promise<ClaimOutcome> {
  return await transaction(ctx, "record_outcome", (): ClaimOutcome => {
    const row = selectRow(ctx, request.delivery_id)
    if (
      row === undefined ||
      (row.state !== "admitting" && row.state !== "admitted") ||
      row.admitted_by === null ||
      !sameProcess(row.admitted_by, request.self)
    ) {
      return { kind: "lost", state: row?.state ?? null }
    }
    const outcome = request.outcome
    if (outcome.kind === "requeue") transition(ctx, row, "queued", request.now)
    else if (outcome.kind === "refused") transition(ctx, row, "refused", request.now, { reason: outcome.reason })
    else {
      write(
        ctx,
        "UPDATE deliveries SET admission_kind = ?, wait_kind = ?, reason = ?, turn_epoch = ?, mode_effective = COALESCE(?, mode_effective), updated_at = ? WHERE delivery_id = ?",
        [
          outcome.admission_kind,
          outcome.wait_kind ?? null,
          storedReasonOf(outcome.admission_kind === "held" ? outcome.engine_turn_cap : undefined),
          outcome.turn_epoch,
          outcome.mode_effective ?? null,
          request.now,
          row.delivery_id,
        ],
      )
      if (row.state !== outcome.kind) transition(ctx, row, outcome.kind, request.now)
    }
    return { kind: "claimed", row: selectRow(ctx, request.delivery_id) as DeliveryRow }
  })
}

export async function refuseQueued(
  ctx: StoreContext,
  request: { readonly now: number; readonly delivery_id: string; readonly reason: RefusalReason },
): Promise<boolean> {
  return await transaction(ctx, "refuse", () => {
    const row = selectRow(ctx, request.delivery_id)
    if (row === undefined || row.state !== "queued") return false
    transition(ctx, row, "refused", request.now, { reason: request.reason })
    unlinkMarker(ctx, row.target_durable_id, row.delivery_id)
    return true
  })
}

/**
 * omo#14313: a delivery the engine took in (`admitting`/`admitted`) and then handed back unread when its session was
 * closed gracefully. The row is refused with `reason`, so its sender reads it as not delivered instead of admitted.
 * An `applied` row (the session read it) is never touched. Answers whether this call refused it.
 */
export async function refuseReturned(
  ctx: StoreContext,
  request: { readonly now: number; readonly delivery_id: string; readonly reason: RefusalReason },
): Promise<boolean> {
  return await transaction(ctx, "refuse_returned", () => {
    const row = selectRow(ctx, request.delivery_id)
    if (row === undefined || (row.state !== "admitting" && row.state !== "admitted")) return false
    transition(ctx, row, "refused", request.now, { reason: request.reason })
    unlinkMarker(ctx, row.target_durable_id, row.delivery_id)
    return true
  })
}

export async function completeReceipt(
  ctx: StoreContext,
  request: {
    readonly now: number
    readonly principal: string
    readonly idempotency_key: string
    readonly result: unknown
  },
): Promise<boolean> {
  return await transaction(
    ctx,
    "complete_receipt",
    () =>
      write(
        ctx,
        "UPDATE receipts SET status = 'completed', result = ?, updated_at = ? WHERE principal = ? AND operation = 'deliver' AND idempotency_key = ? AND status = 'prepared' AND owner_instance = ?",
        [
          JSON.stringify(request.result),
          request.now,
          request.principal,
          request.idempotency_key,
          ctx.config.instance_id,
        ],
      ) === 1,
  )
}

export async function abandonReceipt(
  ctx: StoreContext,
  request: {
    readonly now: number
    readonly principal: string
    readonly idempotency_key: string
    readonly error_note: string
  },
): Promise<boolean> {
  return await transaction(
    ctx,
    "abandon_receipt",
    () =>
      write(
        ctx,
        "UPDATE receipts SET status = 'uncertain', error_note = ?, updated_at = ? WHERE principal = ? AND operation = 'deliver' AND idempotency_key = ? AND status = 'prepared' AND owner_instance = ?",
        [request.error_note, request.now, request.principal, request.idempotency_key, ctx.config.instance_id],
      ) === 1,
  )
}

export function deliveryView(
  ctx: StoreContext,
  deliveryId: string,
): { readonly row: DeliveryRow; readonly queue_position: number } | null {
  const row = selectRow(ctx, deliveryId)
  return row === undefined ? null : { row, queue_position: queuePosition(ctx, row) }
}

export function listDeliveries(
  ctx: StoreContext,
  filter: { readonly target_durable_id?: string; readonly root_id?: string },
): DeliveryRow[] {
  if (filter.target_durable_id !== undefined)
    return selectRows(ctx, "target_durable_id = ?", [filter.target_durable_id], "seq")
  if (filter.root_id !== undefined) return selectRows(ctx, "root_id = ?", [filter.root_id], "created_at, seq")
  return selectRows(ctx, "1 = 1", [], "created_at, seq")
}

export function isReferenced(ctx: StoreContext, durableId: string): boolean {
  const open = Number(
    ctx.sql.one(["n"], `SELECT COUNT(*) AS n FROM deliveries WHERE target_durable_id = ? AND state IN ${OPEN_STATES}`, [
      durableId,
    ])?.n ?? 0,
  )
  if (open > 0) return true
  return markerNames(ctx, durableId).length > 0
}

export function journalMode(ctx: StoreContext): string {
  return String(ctx.sql.one(["journal_mode"], "SELECT journal_mode FROM pragma_journal_mode()")?.journal_mode ?? "")
}

export function stats(ctx: StoreContext): GatewayStoreStats {
  return { ...ctx.stats }
}

export async function migrateLegacyMailboxes(ctx: StoreContext, now: number): Promise<number> {
  let migrated = 0
  for (const directory of ctx.config.legacy_mailbox_directories) {
    const key = `legacy_mailbox:${directory}`
    if (ctx.sql.one(["value"], "SELECT value FROM gateway_meta WHERE key = ?", [key]) !== undefined) continue
    let items: ReturnType<typeof readLegacyMailbox>
    try {
      items = readLegacyMailbox(directory)
    } catch (error) {
      ctx.emit({
        kind: "legacy_mailbox_invalid",
        directory,
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    if (items === null) continue
    const user = safeUserName()
    // An item whose target is not a durable id can never be delivered: it is reported and the
    // directory is still marked migrated, because a later open could do no better. A directory that
    // cannot be read is not marked, so the next open tries again (`legacy_mailbox_invalid`).
    const skipped: readonly LegacyMailboxSkip[] = items
      .filter((item) => !DURABLE_ID_PATTERN.test(item.target))
      .map((item) => ({ message_seq: item.message_seq, target: item.target, reason: "invalid_target" }))
    const deliverable = items.filter((item) => DURABLE_ID_PATTERN.test(item.target))
    migrated += await transaction(ctx, "migrate_legacy", () => {
      let count = 0
      for (const item of deliverable) {
        const deliveryId = `legacy-${argsHash([directory, item.message_seq]).slice(0, 32)}`
        if (selectRow(ctx, deliveryId) !== undefined) continue
        const rootId = `root-${randomUUID()}`
        const sender = `legacy:${directory}`
        write(ctx, "INSERT INTO causal_roots (root_id, origin_principal, created_at, expires_at) VALUES (?, ?, ?, ?)", [
          rootId,
          sender,
          now,
          now + ROOT_LIFETIME_MS,
        ])
        const accepted = Date.parse(item.accepted_at)
        insertDelivery(ctx, {
          delivery_id: deliveryId,
          target_durable_id: item.target,
          seq: allocateSeq(ctx, item.target),
          sender,
          sender_turn: null,
          envelope: {
            provenance: { workspace: "unclassified", project: "legacy-mailbox" },
            origin: {
              external: {
                platform: "legacy_mailbox",
                account_id: user,
                chat_id: directory,
                thread_id: "@chat",
                message_id: item.operation_id,
              },
            },
            actor: "legacy thread mailbox",
            via: [sender],
            root_id: rootId,
            hop: 1,
            delivery_id: deliveryId,
          },
          body: item.message,
          bytes: Buffer.byteLength(item.message),
          mode_requested: item.delivery,
          mode_effective: null,
          expected_turn_id: item.expected_turn_id,
          state: "queued",
          reason: null,
          admitted_by: null,
          claimed_at: null,
          attempt: 0,
          admission_kind: null,
          wait_kind: null,
          turn_epoch: null,
          root_id: rootId,
          hop: 1,
          created_at: Number.isFinite(accepted) ? accepted : now,
          updated_at: now,
          expires_at: now + QUEUED_TTL_MS,
        })
        createMarker(ctx, item.target, deliveryId, true)
        count++
      }
      write(ctx, "INSERT INTO gateway_meta (key, value) VALUES (?, ?)", [
        key,
        JSON.stringify({ migrated_at: now, count, skipped }),
      ])
      return count
    })
    if (skipped.length > 0) ctx.emit({ kind: "legacy_mailbox_skipped", directory, items: skipped })
  }
  return migrated
}

function safeUserName(): string {
  try {
    return userInfo().username
  } catch {
    return "unknown"
  }
}
