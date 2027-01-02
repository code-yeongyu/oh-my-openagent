/**
 * The gateway store's worker thread. It alone opens `<agentDir>/gateway/gateway.sqlite` and runs
 * every statement, lock wait, busy retry and inbox-marker write, so a contended store never blocks
 * the session loop that owns the store facade. Requests run strictly one at a time.
 */
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { parentPort } from "node:worker_threads"

import { CONNECTION_LOST_CODE, connectionLost, isSqliteIoError, watchWalFiles } from "./connection-lost"
import { OPEN_STATES, WAKE_LEASE_MS } from "./constants"
import { lockWaitExceeded } from "./lock-wait"
import { gatewayDatabasePath, gatewayRootDirectory, gatewayWakeMarkerPath } from "./paths"
import { isClaimantDead, processStartTime } from "./process-identity"
import { createTranscriptScanCache } from "./transcript-scan"
import { GatewaySchemaVersionError } from "./schema"
import { isBusyError, Sql, type SqliteConnection, type SqlRow } from "./sql"
import { readTargetBacklogs } from "./backlog"
import { transferBacklog, type BacklogTransferRequest } from "./store-backlog-transfer"
import * as ops from "./store-ops"
import { holdQueued, rereserveTurn } from "./turn-reservation"
import * as receipts from "./store-tool-receipts"
import * as ownership from "./store-ownership"
import { StoreExtensions } from "./store-extension-ops"
import * as sessions from "./store-extension-session-ops"
import * as ledger from "./store-ledger-ops"
import { listSessionOps } from "./extension-registrations"
import { ExtensionTransactionEndedError } from "./extension-transaction"
import type { StoreExtensionRegistration } from "./store-extensions"
import type {
  DeliveryRow,
  GatewayStoreConfig,
  GatewayStoreEvent,
  IntakeOutcome,
  IntakeRequest,
  ProcessIdentity,
  StoreRefusal,
} from "./types"
import type {
  IntakeMark,
  IntakePair,
  OpenIntakeSession,
  QueuedWaitingOn,
  SessionWaitState,
  SessionWork,
} from "./session-wait-types"
import { waitBlocksDelivery } from "./session-wait-types"
import type {
  LostLease,
  WakeRequestOutcome,
  WakeRetryOutcome,
  WakeStartOutcome,
  WakeTakeOverOutcome,
  WokenRowFence,
  WokenSessionFence,
  WokenSessionKey,
  WokenSessionRow,
  WokenSessionStore,
  WokenStateRequest,
} from "./woken-types"

type WorkerRequest = { readonly type: "request"; readonly id: number; readonly op: string; readonly args: unknown }
type WorkerControl = { readonly type: "resume"; readonly hook: string }

const port = parentPort
if (port === null) throw new Error("the gateway store worker must run as a worker thread")

const WAL_SWITCH_RETRY_MS = 10

/** A wake whose open failed for a transient reason is tried again this long after, and given up after this many attempts (A3.1.5). */
const WAKE_RETRY_DELAY_MS = 10_000
const WAKE_MAX_ATTEMPTS = 3
/** A session waiting for a person is looked at again this often (#15290); an unchanged session file opens nothing. */
const WAKE_PERSON_RECHECK_MS = 60_000

// Must match the durable id rule the enqueue applies (store-ops.ts DURABLE_ID_PATTERN).
const INTAKE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

function refusal(
  code: StoreRefusal["code"],
  message: string,
  details?: Readonly<Record<string, unknown>>,
): StoreRefusal {
  return { kind: "refused", code, message, ...(details === undefined ? {} : { details }) }
}

function argsHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

/**
 * A repeat of a delivery whose row is still stored after its receipt expired: answered from that row as the first answer
 * was, with `deduplicated` set, when it carries what the row holds; any other content is an `idempotency_conflict`, as
 * the receipt's argument hash would have answered (the review LOWs of #13212).
 */
function answerFromLedgerRow(
  row: DeliveryRow,
  queuePosition: number,
  ledgerId: string,
  record: IntakeRequest["record"],
): IntakeOutcome {
  const sameContent =
    row.target_durable_id === record.sessionId &&
    row.verbatim_text === record.text &&
    row.verbatim_display_text === record.displayText &&
    row.hop === record.chainCount &&
    row.envelope.origin !== undefined &&
    "session" in row.envelope.origin &&
    row.envelope.origin.session === (record.sender.kind === "agent" ? record.sender.session_id : undefined)
  if (!sameContent)
    return refusal("idempotency_conflict", "This delivery id was already taken in with other content.", {
      ledger_id: ledgerId,
    })
  return {
    kind: "queued",
    delivery_id: record.deliveryId,
    row_id: row.delivery_id,
    ledger_id: ledgerId,
    queue_position: queuePosition,
    deduplicated: true,
  }
}

/**
 * Takes in a record another device's service attested, for a session on this device that is not running (#13037, design
 * 5.5). Every refusal here happens before the commit; an accepted record is the enqueue transaction's row, receipt, budgets
 * and inbox marker in one commit, its receipt completed with the answer so a repeat from the same device replays it.
 */
async function intake(ctx: ops.StoreContext, request: IntakeRequest): Promise<IntakeOutcome> {
  const record = request.record
  const device = request.attested_device
  if (
    !INTAKE_ID_PATTERN.test(device) ||
    !INTAKE_ID_PATTERN.test(record.deliveryId) ||
    !INTAKE_ID_PATTERN.test(record.sessionId) ||
    typeof record.text !== "string" ||
    typeof record.displayText !== "string" ||
    !Number.isSafeInteger(record.chainCount) ||
    record.chainCount < 1
  ) {
    return refusal("invalid_arguments", "The intake record is malformed.")
  }
  const senderSession = record.sender.kind === "agent" ? record.sender.session_id : undefined
  if (senderSession === undefined || !INTAKE_ID_PATTERN.test(senderSession)) {
    return refusal("unsupported", "Only an agent sender can reach a session that is not running.", {
      reason: "sender_not_allowed",
    })
  }
  if (record.deliverAs !== "followUp") {
    return refusal("turn_conflict", "A session that is not running has no turn to steer.", {
      target: record.sessionId,
    })
  }
  if (request.target_session_kind !== "interactive") {
    return refusal("not_resumable", "A child or worker session is not started for a delivery.", {
      reason: "not_wakeable",
    })
  }
  if (request.chain_count_limit !== undefined && record.chainCount > request.chain_count_limit) {
    return refusal("unsupported", "The delivery's chain is over this machine's chain limit.", {
      reason: "chain_count_limit",
      chain_count: record.chainCount,
      limit: request.chain_count_limit,
    })
  }
  const ledgerId = `device:${device}/${record.deliveryId}`
  // The receipt is keyed by the attested device alone, like the ledger id: the session a record claims cannot turn a
  // repeated delivery id into a second delivery.
  const principal = `device:${device}`
  const name = record.sender.name?.trim()
  let outcome: Awaited<ReturnType<typeof ops.enqueue>>
  try {
    outcome = await ops.enqueue(
      ctx,
      {
        provenance: { ...request.provenance, device },
        now: request.now,
        delivery_id: randomUUID(),
        target_durable_id: record.sessionId,
        sender_principal: principal,
        rate_principal: `device:${device}`,
        sender_node: `${principal}#session:${senderSession}`,
        sender_turn: null,
        cause_delivery_id: null,
        inbound_hop: record.chainCount - 1,
        claimed_root_id: null,
        origin: { session: senderSession },
        actor: name === undefined || name === "" ? senderSession : name,
        body: record.text,
        mode: "follow_up",
        expected_turn_id: null,
        binding: null,
        receipt: {
          idempotency_key: record.deliveryId,
          args_hash: argsHash({
            target: record.sessionId,
            text: record.text,
            display_text: record.displayText,
            deliver_as: record.deliverAs,
            chain_count: record.chainCount,
          }),
        },
        endpoint_kind: null,
      },
      {
        ledger_id: ledgerId,
        verbatim_text: record.text,
        verbatim_display_text: record.displayText,
        answer: (row, position) => ({
          kind: "queued",
          delivery_id: record.deliveryId,
          row_id: row.delivery_id,
          ledger_id: ledgerId,
          queue_position: position,
        }),
        existing: (row, position) => ({ kind: "replay", result: answerFromLedgerRow(row, position, ledgerId, record) }),
      },
    )
  } catch (error) {
    // The ledger row is looked up inside the same transaction before the insert, so the unique index on ledger_id is
    // never met here; if it is, intake still answers from the row rather than let the raw constraint error out.
    if (!(error instanceof Error && /UNIQUE constraint failed: deliveries\.ledger_id/.test(error.message))) throw error
    const held = ctx.sql.one(["delivery_id"], "SELECT delivery_id FROM deliveries WHERE ledger_id = ?", [ledgerId])
    const view = held === undefined ? null : ops.deliveryView(ctx, String(held.delivery_id))
    if (view === null) throw error
    return answerFromLedgerRow(view.row, view.queue_position, ledgerId, record)
  }
  if (outcome.kind === "inserted" || outcome.kind === "collapsed") {
    return {
      kind: "queued",
      delivery_id: record.deliveryId,
      row_id: outcome.row.delivery_id,
      ledger_id: ledgerId,
      queue_position: outcome.queue_position,
      deduplicated: outcome.kind === "collapsed",
    }
  }
  if (outcome.kind === "replay") {
    const result = outcome.result as IntakeOutcome
    return result.kind === "queued" ? { ...result, deduplicated: true } : result
  }
  return outcome
}

const queue: WorkerRequest[] = []
const barriers = new Map<string, () => void>()
let running = false
let context: ops.StoreContext | undefined
let connection: SqliteConnection | undefined
/** Names a `-wal`/`-shm` file of the open connection that was removed or replaced since it opened. */
let walFilesLost: (() => string | undefined) | undefined
let extensions: StoreExtensions | undefined
/** The extension whose registration or call ran most recently; a late error is attributed to it. */
let lastExtensionActivity: string | undefined
function lateTransactionError(error: unknown): void {
  if (error instanceof ExtensionTransactionEndedError) {
    emit({ kind: "extension_error", extension: error.extension, phase: "stale_transaction", error: error.message })
    return
  }
  // A late asynchronous error fires after its operation returned: report it as a store event,
  // attributed to the most recent extension activity on a best effort, and keep the worker (and
  // with it the store) serving instead of letting the process default take the worker down.
  emit({
    kind: "extension_error",
    extension: lastExtensionActivity ?? "worker",
    phase: "async",
    error: error instanceof Error ? error.message : String(error),
  })
}

process.on("uncaughtException", lateTransactionError)
process.on("unhandledRejection", lateTransactionError)

port.on("message", (message: WorkerRequest | WorkerControl) => {
  if (message.type === "resume") {
    barriers.get(message.hook)?.()
    barriers.delete(message.hook)
    return
  }
  queue.push(message)
  void pump()
})

async function pump(): Promise<void> {
  if (running) return
  running = true
  try {
    for (let request = queue.shift(); request !== undefined; request = queue.shift()) {
      try {
        const value = await dispatch(request.op, request.args)
        port?.postMessage({ type: "response", id: request.id, ok: true, value })
      } catch (error) {
        port?.postMessage({
          type: "response",
          id: request.id,
          ok: false,
          error: {
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
            code: isSqliteIoError(error)
              ? CONNECTION_LOST_CODE
              : typeof (error as { code?: unknown } | null)?.code === "string"
                ? (error as { code: string }).code
                : undefined,
            details: error instanceof GatewaySchemaVersionError ? error.details : undefined,
          },
        })
      }
    }
  } finally {
    running = false
  }
}

function emit(event: GatewayStoreEvent): void {
  port?.postMessage({ type: "event", event })
}

function requireContext(): ops.StoreContext {
  if (context === undefined) throw new Error("the gateway store is not open")
  return context
}

// The record of woken sessions (#13037 A3.1). Every write is one `BEGIN IMMEDIATE` transaction: a row leaves `requested`
// in one transaction, with no count on how many rows may be past it (the carrier defers a start only on measured host
// memory, `wake/memory-headroom.ts`). A lease is fenced by generation and phase: deferral drops the lease without
// consuming the next start's generation. Deletion reserves a higher generation for any future request.
const WOKEN_COLUMNS = [
  "durable_id",
  "session_file",
  "host_instance",
  "state",
  "requested_at",
  "opened_at",
  "first_waiting_at",
  "lease_owner",
  "lease_expires_at",
  "generation",
  "attempts",
  "next_attempt_at",
] as const

const LOST_LEASE: LostLease = { kind: "lost_lease" }

type Timed<T> = T & { readonly now: number }

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

function wokenRowFrom(record: SqlRow): WokenSessionRow {
  return {
    durable_id: String(record.durable_id),
    session_file: String(record.session_file),
    host_instance: record.host_instance === null ? null : String(record.host_instance),
    state: record.state as WokenSessionRow["state"],
    requested_at: Number(record.requested_at),
    opened_at: nullableNumber(record.opened_at),
    first_waiting_at: nullableNumber(record.first_waiting_at),
    lease_owner: record.lease_owner === null ? null : (JSON.parse(String(record.lease_owner)) as ProcessIdentity),
    lease_expires_at: nullableNumber(record.lease_expires_at),
    generation: Number(record.generation),
    attempts: Number(record.attempts),
    next_attempt_at: nullableNumber(record.next_attempt_at),
  }
}

function selectWokenRow(ctx: ops.StoreContext, durableId: string): WokenSessionRow | undefined {
  const found = ctx.sql.one(
    WOKEN_COLUMNS,
    `SELECT ${WOKEN_COLUMNS.join(", ")} FROM woken_sessions WHERE durable_id = ?`,
    [durableId],
  )
  return found === undefined ? undefined : wokenRowFrom(found)
}

function requireWokenRow(ctx: ops.StoreContext, durableId: string): WokenSessionRow {
  const row = selectWokenRow(ctx, durableId)
  if (row === undefined) throw new Error(`woken session ${durableId} vanished inside its own transaction`)
  return row
}

/**
 * The wake hint carriers watch: a temp file renamed over `wake.marker`, rewritten while the write lock is held, so like the
 * inbox marker it is only ever early. Written when a wake is requested and when a row ends (a place freed lets a
 * `requested` row start).
 */
function touchWakeMarker(ctx: ops.StoreContext, durableId: string, now: number): void {
  const marker = gatewayWakeMarkerPath(ctx.config.agent_dir)
  mkdirSync(dirname(marker), { recursive: true, mode: 0o700 })
  const temporary = `${marker}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify({ durable_id: durableId, written_at: now }), { mode: 0o600 })
  renameSync(temporary, marker)
}

const WAKE_FENCE = "durable_id = ? AND generation = ? AND (state = 'requested') = ?"

function fenced(
  ctx: ops.StoreContext,
  fence: WokenSessionFence,
  set: string,
  params: readonly (string | number | null)[],
  requested = false,
): boolean {
  return (
    ops.write(ctx, `UPDATE woken_sessions SET ${set} WHERE ${WAKE_FENCE}`, [
      ...params,
      fence.durable_id,
      fence.generation,
      requested ? 1 : 0,
    ]) === 1
  )
}

// A single floor covers every durable ID. Deleting a lower generation later must never move it back.
// This and the deletion share the caller's write transaction, including on the final failed attempt.
function deleteWake(ctx: ops.StoreContext, fence: WokenSessionFence, requested = false): boolean {
  const deleted = ops.write(ctx, `DELETE FROM woken_sessions WHERE ${WAKE_FENCE}`, [
    fence.durable_id,
    fence.generation,
    requested ? 1 : 0,
  ])
  if (deleted !== 1) return false
  ops.write(
    ctx,
    `INSERT INTO gateway_meta (key, value) VALUES ('wake_generation_floor', ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value
     WHERE CAST(value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
    [String(fence.generation + 1)],
  )
  return true
}

async function requestWake(
  ctx: ops.StoreContext,
  request: Timed<WokenSessionKey & { readonly session_file: string }>,
): Promise<WakeRequestOutcome> {
  return await ops.transaction(ctx, "woken_request", () => {
    const created =
      ops.write(
        ctx,
        `INSERT OR IGNORE INTO woken_sessions (durable_id, session_file, state, requested_at, generation)
         VALUES (?, ?, 'requested', ?, COALESCE((SELECT CAST(value AS INTEGER) FROM gateway_meta WHERE key = 'wake_generation_floor'), 0))`,
        [request.durable_id, request.session_file, request.now],
      ) === 1
    touchWakeMarker(ctx, request.durable_id, request.now)
    return { kind: "requested", row: requireWokenRow(ctx, request.durable_id), created }
  })
}

async function startWake(ctx: ops.StoreContext, request: Timed<WokenSessionKey>): Promise<WakeStartOutcome> {
  return await ops.transaction(ctx, "woken_start", (): WakeStartOutcome => {
    const row = selectWokenRow(ctx, request.durable_id)
    if (row === undefined) return { kind: "not_found" }
    if (row.state !== "requested") return { kind: "in_progress", row }
    if (row.next_attempt_at !== null && row.next_attempt_at > request.now)
      return { kind: "not_yet", next_attempt_at: row.next_attempt_at }
    ops.write(
      ctx,
      "UPDATE woken_sessions SET state = 'opening', lease_owner = ?, lease_expires_at = ?, generation = generation + 1, next_attempt_at = NULL WHERE durable_id = ?",
      [JSON.stringify(ctx.self), request.now + WAKE_LEASE_MS, request.durable_id],
    )
    return { kind: "started", row: requireWokenRow(ctx, request.durable_id) }
  })
}

async function renewLease(
  ctx: ops.StoreContext,
  request: Timed<WokenSessionFence>,
): Promise<{ readonly kind: "renewed"; readonly row: WokenSessionRow } | LostLease> {
  return await ops.transaction(ctx, "woken_renew", () =>
    fenced(ctx, request, "lease_expires_at = ?", [request.now + WAKE_LEASE_MS])
      ? { kind: "renewed" as const, row: requireWokenRow(ctx, request.durable_id) }
      : LOST_LEASE,
  )
}

/**
 * Takes over a row whose lease ran out. The previous owner is probed BEFORE the lock (the probe can be slow), with the
 * probe `reconcile` uses for a claimant; the write then requires the generation that was judged.
 */
async function takeOverWake(ctx: ops.StoreContext, request: Timed<WokenSessionKey>): Promise<WakeTakeOverOutcome> {
  const seen = selectWokenRow(ctx, request.durable_id)
  if (seen === undefined) return { kind: "not_found" }
  if (seen.lease_owner === null || seen.lease_expires_at === null) return { kind: "not_leased", row: seen }
  if (seen.lease_expires_at > request.now) return { kind: "lease_live", row: seen }
  const previousOwnerAlive = !(await isClaimantDead(seen.lease_owner))
  return await ops.transaction(ctx, "woken_take_over", (): WakeTakeOverOutcome => {
    const current = selectWokenRow(ctx, request.durable_id)
    if (current === undefined) return { kind: "not_found" }
    if (current.generation !== seen.generation) return LOST_LEASE
    if (current.lease_owner === null || current.lease_expires_at === null) return { kind: "not_leased", row: current }
    if (current.lease_expires_at > request.now) return { kind: "lease_live", row: current }
    fenced(ctx, current, "lease_owner = ?, lease_expires_at = ?, generation = generation + 1", [
      JSON.stringify(ctx.self),
      request.now + WAKE_LEASE_MS,
    ])
    return {
      kind: "taken_over",
      row: requireWokenRow(ctx, request.durable_id),
      previous_owner_alive: previousOwnerAlive,
    }
  })
}

async function setWokenState(
  ctx: ops.StoreContext,
  request: Timed<WokenStateRequest>,
): Promise<{ readonly kind: "ok"; readonly row: WokenSessionRow } | LostLease> {
  return await ops.transaction(ctx, "woken_set_state", () => {
    const opened = request.state === "open" ? request.now : null
    const written = fenced(
      ctx,
      request,
      "state = ?, opened_at = COALESCE(opened_at, ?), host_instance = COALESCE(?, host_instance)",
      [request.state, opened, request.host_instance ?? null],
    )
    return written ? { kind: "ok" as const, row: requireWokenRow(ctx, request.durable_id) } : LOST_LEASE
  })
}

async function recordWaiting(
  ctx: ops.StoreContext,
  request: Timed<WokenSessionFence>,
): Promise<{ readonly kind: "ok"; readonly row: WokenSessionRow } | LostLease> {
  return await ops.transaction(ctx, "woken_record_waiting", () =>
    fenced(ctx, request, "first_waiting_at = COALESCE(first_waiting_at, ?)", [request.now])
      ? { kind: "ok" as const, row: requireWokenRow(ctx, request.durable_id) }
      : LOST_LEASE,
  )
}

/**
 * A row leaving `opening` without the session being opened lifts the gate under which the session's own drain admitted
 * nothing (A3.1.5): its queued rows are handed back to that drain (#15297).
 */
function releaseOpeningGate(ctx: ops.StoreContext, row: WokenSessionRow | undefined): void {
  if (row?.state === "opening") ops.republishQueuedMarkers(ctx, row.durable_id)
}

/** A transient open failure (A3.1.5): back to `requested` with the next attempt's time, or deleted at the last attempt. */
async function retryWakeLater(ctx: ops.StoreContext, request: Timed<WokenSessionFence>): Promise<WakeRetryOutcome> {
  return await ops.transaction(ctx, "woken_retry_later", (): WakeRetryOutcome => {
    const row = selectWokenRow(ctx, request.durable_id)
    if (row === undefined || row.generation !== request.generation || row.state === "requested") return LOST_LEASE
    releaseOpeningGate(ctx, row)
    const attempts = row.attempts + 1
    if (attempts >= WAKE_MAX_ATTEMPTS) {
      if (!deleteWake(ctx, request)) return LOST_LEASE
      touchWakeMarker(ctx, request.durable_id, request.now)
      return { kind: "failed", attempts }
    }
    fenced(
      ctx,
      request,
      "state = 'requested', lease_owner = NULL, lease_expires_at = NULL, attempts = ?, next_attempt_at = ?",
      [attempts, request.now + WAKE_RETRY_DELAY_MS],
    )
    return { kind: "deferred", row: requireWokenRow(ctx, request.durable_id) }
  })
}

/** A person's wait (#15290): back to `requested` for a re-check, never counted as a failed attempt. */
async function waitForPerson(
  ctx: ops.StoreContext,
  request: Timed<WokenRowFence>,
): Promise<{ readonly kind: "ok"; readonly row: WokenSessionRow } | LostLease> {
  return await ops.transaction(ctx, "woken_wait_for_person", () => {
    const before = selectWokenRow(ctx, request.durable_id)
    if (
      !fenced(
        ctx,
        request,
        "state = 'requested', lease_owner = NULL, lease_expires_at = NULL, first_waiting_at = NULL, next_attempt_at = ?",
        [request.now + WAKE_PERSON_RECHECK_MS],
        request.requested,
      )
    )
      return LOST_LEASE
    releaseOpeningGate(ctx, before)
    return { kind: "ok" as const, row: requireWokenRow(ctx, request.durable_id) }
  })
}

async function endWake(
  ctx: ops.StoreContext,
  request: Timed<WokenRowFence>,
): Promise<{ readonly kind: "ended" } | LostLease> {
  return await ops.transaction(ctx, "woken_end", () => {
    const before = selectWokenRow(ctx, request.durable_id)
    if (!deleteWake(ctx, request, request.requested)) return LOST_LEASE
    releaseOpeningGate(ctx, before)
    touchWakeMarker(ctx, request.durable_id, request.now)
    return { kind: "ended" as const }
  })
}

function isGated(ctx: ops.StoreContext, request: Timed<WokenSessionKey>): boolean {
  return ops.openingGated(ctx, request.durable_id, request.now)
}

function listWoken(ctx: ops.StoreContext): WokenSessionRow[] {
  return ctx.sql
    .all(WOKEN_COLUMNS, `SELECT ${WOKEN_COLUMNS.join(", ")} FROM woken_sessions`, [], "requested_at, durable_id")
    .map(wokenRowFrom)
}

async function clearWaiting(
  ctx: ops.StoreContext,
  request: Timed<WokenSessionFence>,
): Promise<{ readonly kind: "ok" } | LostLease> {
  return await ops.transaction(ctx, "woken_clear_waiting", () =>
    fenced(ctx, request, "first_waiting_at = NULL", []) ? { kind: "ok" as const } : LOST_LEASE,
  )
}

// What the carrier and the consumer keep beside the woken row (#13037 A2.6, A3.2.8, A3.5.3, A5.3), kept inside the worker
// like the woken ops so no module is reachable only from the worker entry.
type WaitKey = { readonly durable_id: string; readonly now: number }

function waitStateFrom(record: SqlRow): SessionWaitState {
  const kinds: unknown = JSON.parse(String(record.hold_kinds))
  return {
    durable_id: String(record.durable_id),
    wait: record.wait === "held" ? "held" : "waiting",
    hold_kinds: Array.isArray(kinds) ? kinds.map(String) : [],
    file_size: Number(record.file_size),
    written_at: Number(record.written_at),
  }
}

function readWait(ctx: ops.StoreContext, request: WaitKey): SessionWaitState | null {
  const found = ctx.sql.one(
    ["durable_id", "wait", "hold_kinds", "file_size", "written_at"],
    "SELECT durable_id, wait, hold_kinds, file_size, written_at FROM session_wait WHERE durable_id = ?",
    [request.durable_id],
  )
  return found === undefined ? null : waitStateFrom(found)
}

async function writeWait(
  ctx: ops.StoreContext,
  request: Omit<SessionWaitState, "written_at"> & WaitKey,
): Promise<void> {
  await ops.transaction(ctx, "wait_write", () => {
    ops.write(
      ctx,
      `INSERT INTO session_wait (durable_id, wait, hold_kinds, file_size, written_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (durable_id) DO UPDATE SET wait = excluded.wait, hold_kinds = excluded.hold_kinds,
         file_size = excluded.file_size, written_at = excluded.written_at`,
      [request.durable_id, request.wait, JSON.stringify(request.hold_kinds), request.file_size, request.now],
    )
  })
}

async function clearWait(ctx: ops.StoreContext, request: WaitKey): Promise<void> {
  await ops.transaction(ctx, "wait_clear", () => {
    ops.write(ctx, "DELETE FROM session_wait WHERE durable_id = ?", [request.durable_id])
  })
}

/** A hold is reported before the wake, and a person's wait reads as approval (A2.6). */
function waitingOn(ctx: ops.StoreContext, request: WaitKey): QueuedWaitingOn | null {
  const wait = readWait(ctx, request)
  if (wait !== null && waitBlocksDelivery(wait)) return { kind: wait.wait === "held" ? "hold" : "approval" }
  const woken = ctx.sql.one(["n"], "SELECT COUNT(*) AS n FROM woken_sessions WHERE durable_id = ?", [
    request.durable_id,
  ])
  return Number(woken?.n ?? 0) > 0 ? { kind: "wake" } : null
}

async function countWake(
  ctx: ops.StoreContext,
  request: WaitKey & { readonly human_input_revision: number | null },
): Promise<{ readonly count: number }> {
  return await ops.transaction(ctx, "wake_count", () => {
    const found = ctx.sql.one(
      ["count", "human_input_revision"],
      "SELECT count, human_input_revision FROM wake_counts WHERE durable_id = ?",
      [request.durable_id],
    )
    const stored = found?.human_input_revision ?? null
    const moved =
      found === undefined || (request.human_input_revision !== null && Number(stored) !== request.human_input_revision)
    const count = moved ? 1 : Number(found?.count ?? 0) + 1
    ops.write(
      ctx,
      `INSERT INTO wake_counts (durable_id, count, human_input_revision) VALUES (?, ?, ?)
       ON CONFLICT (durable_id) DO UPDATE SET count = excluded.count, human_input_revision = excluded.human_input_revision`,
      [request.durable_id, count, request.human_input_revision ?? (stored === null ? null : Number(stored))],
    )
    return { count }
  })
}

function wakeCount(ctx: ops.StoreContext, request: WaitKey): number {
  return Number(
    ctx.sql.one(["count"], "SELECT count FROM wake_counts WHERE durable_id = ?", [request.durable_id])?.count ?? 0,
  )
}

async function resetCount(ctx: ops.StoreContext, request: WaitKey): Promise<void> {
  await ops.transaction(ctx, "wake_count_reset", () => {
    ops.write(ctx, "DELETE FROM wake_counts WHERE durable_id = ?", [request.durable_id])
  })
}

function sessionWorkOf(ctx: ops.StoreContext, request: WaitKey): SessionWork {
  const count = (state: string): number =>
    Number(
      ctx.sql.one(["n"], "SELECT COUNT(*) AS n FROM deliveries WHERE target_durable_id = ? AND state = ?", [
        request.durable_id,
        state,
      ])?.n ?? 0,
    )
  return { queued: count("queued"), claimed: count("admitting"), unapplied: count("admitted") }
}

type MarkNow = { readonly now: number }

const MARK_DEVICE = "json_extract(envelope, '$.provenance.device')"
/** The intake rows of one (sender device, session) pair: their ledger id is `device:<attested device>/<sender's id>`. */
const MARK_PAIR_ROWS = `target_durable_id = ? AND ledger_id IS NOT NULL AND substr(ledger_id, 1, length(?)) = ?`
const markPairParams = (pair: IntakePair): readonly string[] => {
  const prefix = `device:${pair.sender_device}/`
  return [pair.session_id, prefix, prefix]
}

async function recordIntakeCommand(
  ctx: ops.StoreContext,
  request: IntakePair & MarkNow & { readonly command_id: string; readonly ledger_id?: string },
): Promise<void> {
  await ops.transaction(ctx, "intake_mark", () => {
    if (request.ledger_id !== undefined)
      ops.write(ctx, "INSERT OR IGNORE INTO intake_commands (ledger_id, command_id) VALUES (?, ?)", [
        request.ledger_id,
        request.command_id,
      ])
    ops.write(
      ctx,
      `INSERT INTO intake_marks (sender_device, session_id, last_command_id, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (sender_device, session_id) DO UPDATE SET last_command_id = excluded.last_command_id,
         updated_at = excluded.updated_at`,
      [request.sender_device, request.session_id, request.command_id, request.now],
    )
  })
}

function openMarkRows(ctx: ops.StoreContext, pair: IntakePair): number {
  return Number(
    ctx.sql.one(["n"], `SELECT COUNT(*) AS n FROM deliveries WHERE ${MARK_PAIR_ROWS} AND state IN ${OPEN_STATES}`, [
      ...markPairParams(pair),
    ])?.n ?? 0,
  )
}

function markedPairs(ctx: ops.StoreContext): IntakePair[] {
  return ctx.sql
    .all(
      ["sender_device", "session_id"],
      "SELECT sender_device, session_id FROM intake_marks",
      [],
      "sender_device, session_id",
    )
    .map((row) => ({ sender_device: String(row.sender_device), session_id: String(row.session_id) }))
}

function pendingMarks(ctx: ops.StoreContext): IntakeMark[] {
  return ctx.sql
    .all(
      ["sender_device", "session_id", "last_command_id"],
      "SELECT sender_device, session_id, last_command_id FROM intake_marks",
      [],
      "sender_device, session_id",
    )
    .map((row) => ({
      sender_device: String(row.sender_device),
      session_id: String(row.session_id),
      last_command_id: String(row.last_command_id),
    }))
    .filter((mark) => openMarkRows(ctx, mark) > 0)
}

async function drainedMark(
  ctx: ops.StoreContext,
  request: IntakePair & MarkNow,
): Promise<{ readonly drained: true; readonly last_command_id: string } | { readonly drained: false }> {
  return await ops.transaction(ctx, "intake_drained", () => {
    if (openMarkRows(ctx, request) > 0) return { drained: false as const }
    const mark = ctx.sql.one(
      ["last_command_id"],
      "SELECT last_command_id FROM intake_marks WHERE sender_device = ? AND session_id = ?",
      [request.sender_device, request.session_id],
    )
    if (mark === undefined) return { drained: false as const }
    ops.write(ctx, "DELETE FROM intake_marks WHERE sender_device = ? AND session_id = ?", [
      request.sender_device,
      request.session_id,
    ])
    return { drained: true as const, last_command_id: String(mark.last_command_id) }
  })
}

/**
 * Sessions a sweep may wake (5.4 step 6): rows that are queued, or claimed by a claimant that is dead (a host that
 * exited holding them, #15674), with the devices of the intake rows among them and whether any is a same-device row.
 * Claimants are probed outside any transaction.
 */
async function openIntakeSessions(ctx: ops.StoreContext): Promise<OpenIntakeSession[]> {
  const rows = ctx.sql.all(
    ["target_durable_id", "device", "state", "admitted_by", "ledger_id"],
    `SELECT target_durable_id, ${MARK_DEVICE} AS device, state, admitted_by, ledger_id FROM deliveries
     WHERE state IN ${OPEN_STATES}`,
    [],
    "target_durable_id",
  )
  const sessions = new Map<string, { readonly devices: Set<string>; local: boolean }>()
  for (const row of rows) {
    if (row.state !== "queued") {
      const claimant = row.admitted_by === null ? null : (JSON.parse(String(row.admitted_by)) as ProcessIdentity)
      if (claimant !== null && !(await isClaimantDead(claimant))) continue
    }
    const session = sessions.get(String(row.target_durable_id)) ?? { devices: new Set<string>(), local: false }
    if (row.ledger_id === null) session.local = true
    else if (row.device !== null) session.devices.add(String(row.device))
    sessions.set(String(row.target_durable_id), session)
  }
  return [...sessions.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([durable_id, session]) => ({ durable_id, devices: [...session.devices], local: session.local }))
}

function commandForRow(ctx: ops.StoreContext, request: { readonly ledger_id: string }): string | null {
  const found = ctx.sql.one(["command_id"], "SELECT command_id FROM intake_commands WHERE ledger_id = ?", [
    request.ledger_id,
  ])
  return found === undefined ? null : String(found.command_id)
}

function openForMarkCommand(
  ctx: ops.StoreContext,
  request: { readonly sender_device: string; readonly command_id: string },
): boolean {
  const prefix = `device:${request.sender_device}/`
  return (
    Number(
      ctx.sql.one(
        ["n"],
        `SELECT COUNT(*) AS n FROM intake_commands c JOIN deliveries d ON d.ledger_id = c.ledger_id
         WHERE c.command_id = ? AND substr(c.ledger_id, 1, length(?)) = ? AND d.state IN ${OPEN_STATES}`,
        [request.command_id, prefix, prefix],
      )?.n ?? 0,
    ) > 0
  )
}

type WokenRequest<K extends keyof WokenSessionStore> = Parameters<WokenSessionStore[K]>[0] & { readonly now: number }

/** The woken-session ops (#13037 A3.1): kept inside the worker, like the intake op, so no module gains worker-only exports. */
async function dispatchWoken(ctx: ops.StoreContext, op: string, args: unknown): Promise<unknown> {
  switch (op) {
    case "woken_request":
      return await requestWake(ctx, args as WokenRequest<"request">)
    case "woken_start":
      return await startWake(ctx, args as WokenRequest<"start">)
    case "woken_renew":
      return await renewLease(ctx, args as WokenRequest<"renew">)
    case "woken_take_over":
      return await takeOverWake(ctx, args as WokenRequest<"takeOver">)
    case "woken_set_state":
      return await setWokenState(ctx, args as WokenRequest<"setState">)
    case "woken_record_waiting":
      return await recordWaiting(ctx, args as WokenRequest<"recordWaiting">)
    case "woken_retry_later":
      return await retryWakeLater(ctx, args as WokenRequest<"retryLater">)
    case "woken_wait_for_person":
      return await waitForPerson(ctx, args as WokenRequest<"waitForPerson">)
    case "woken_end":
      return await endWake(ctx, args as WokenRequest<"end">)
    case "woken_clear_waiting":
      return await clearWaiting(ctx, args as WokenRequest<"clearWaiting">)
    case "woken_count_wake":
      return await countWake(ctx, args as WokenRequest<"countWake">)
    case "woken_wake_count":
      return wakeCount(ctx, args as WokenRequest<"wakeCount">)
    case "woken_reset_count":
      return await resetCount(ctx, args as WokenRequest<"resetCount">)
    case "woken_session_work":
      return sessionWorkOf(ctx, args as WokenRequest<"sessionWork">)
    case "woken_wait_write":
      return await writeWait(ctx, args as Parameters<typeof writeWait>[1])
    case "woken_wait_read":
      return readWait(ctx, args as Parameters<typeof readWait>[1])
    case "woken_wait_clear":
      return await clearWait(ctx, args as Parameters<typeof clearWait>[1])
    case "woken_waiting_on":
      return waitingOn(ctx, args as Parameters<typeof waitingOn>[1])
    case "woken_mark_record":
      return await recordIntakeCommand(ctx, args as Parameters<typeof recordIntakeCommand>[1])
    case "woken_mark_marked":
      return markedPairs(ctx)
    case "woken_mark_pending":
      return pendingMarks(ctx)
    case "woken_mark_drained":
      return await drainedMark(ctx, args as Parameters<typeof drainedMark>[1])
    case "woken_command_for":
      return commandForRow(ctx, args as Parameters<typeof commandForRow>[1])
    case "woken_open_for_command":
      return openForMarkCommand(ctx, args as Parameters<typeof openForMarkCommand>[1])
    case "woken_open_sessions":
      return await openIntakeSessions(ctx)
    case "woken_gated":
      return isGated(ctx, args as WokenRequest<"gated">)
    case "woken_list":
      return listWoken(ctx)
    default:
      throw new Error(`unknown gateway store op ${op}`)
  }
}

async function dispatch(op: string, args: unknown): Promise<unknown> {
  if (op === "init") return await open(args as { readonly config: GatewayStoreConfig; readonly now: number })
  if (op === "close") {
    connection?.close()
    connection = undefined
    context = undefined
    extensions = undefined
    walFilesLost = undefined
    return null
  }
  const lost = walFilesLost?.()
  if (lost !== undefined) throw connectionLost(lost)
  const ctx = requireContext()
  // Another process may have migrated the store since this worker opened it (#14622 review M5, M7): every op re-reads
  // the schema and reads its data in one snapshot, and every write re-reads it under its write lock.
  return await ops.inCheckedSnapshot(ctx, () => dispatchOp(ctx, op, args))
}

async function dispatchOp(ctx: ops.StoreContext, op: string, args: unknown): Promise<unknown> {
  if (op.startsWith("woken_")) return await dispatchWoken(ctx, op, args)
  switch (op) {
    case "extension_register": {
      const request = args as {
        readonly extension: StoreExtensionRegistration
        readonly now: number
        readonly restored_at?: number
      }
      lastExtensionActivity = request.extension.name
      const result = await extensions?.register(request.extension, request.now, request.restored_at)
      return { result, retained: extensions?.holds(request.extension) === true }
    }
    case "extension_call":
    case "extension_session_call": {
      const request = args as {
        readonly name: string
        readonly op: string
        readonly args: unknown
        readonly now: number
      }
      lastExtensionActivity = request.name
      if (extensions === undefined) return undefined
      return op === "extension_call"
        ? await extensions.call(request.name, request.op, request.args, request.now)
        : await sessions.sessionCall(ctx, extensions, args as sessions.SessionCallRequest)
    }
    case "session_callable_ops":
      return listSessionOps(ctx)
    case "record_thread_creation":
      return await ledger.recordThreadCreation(ctx, args as Parameters<typeof ledger.recordThreadCreation>[1])
    case "thread_opener":
      return ledger.threadOpener(ctx, (args as { readonly created: string }).created)
    case "thread_openers":
      return ledger.threadOpeners(ctx, (args as { readonly created: readonly string[] }).created)
    case "thread_children":
      return ledger.threadChildren(ctx, (args as { readonly creator: string }).creator)
    case "hand_over_thread":
      return await ledger.handOverThread(ctx, args as Parameters<typeof ledger.handOverThread>[1])
    case "set_thread_metadata":
      return await ledger.setThreadMetadata(ctx, args as Parameters<typeof ledger.setThreadMetadata>[1])
    case "thread_metadata":
      return ledger.threadMetadata(ctx, (args as { readonly durable_id: string }).durable_id)
    case "mark_notice_seen":
      return await ledger.markNoticeSeen(ctx, args as Parameters<typeof ledger.markNoticeSeen>[1])
    case "enqueue":
      return await ops.enqueue(ctx, args as Parameters<typeof ops.enqueue>[1])
    case "intake":
      return await intake(ctx, args as IntakeRequest)
    case "reconcile":
      return await ops.reconcile(ctx, args as Parameters<typeof ops.reconcile>[1])
    case "claim":
      return await ops.claim(ctx, args as Parameters<typeof ops.claim>[1])
    case "record_outcome":
      return await ops.recordOutcome(ctx, args as Parameters<typeof ops.recordOutcome>[1])
    case "refuse_queued":
      return await ops.refuseQueued(ctx, args as Parameters<typeof ops.refuseQueued>[1])
    case "hold_queued":
      return await holdQueued(ctx, args as Parameters<typeof holdQueued>[1])
    case "rereserve_turn":
      return await rereserveTurn(ctx, args as Parameters<typeof rereserveTurn>[1])
    case "refuse_returned":
      return await ops.refuseReturned(ctx, args as Parameters<typeof ops.refuseReturned>[1])
    case "complete_receipt":
      return await ops.completeReceipt(ctx, args as Parameters<typeof ops.completeReceipt>[1])
    case "abandon_receipt":
      return await ops.abandonReceipt(ctx, args as Parameters<typeof ops.abandonReceipt>[1])
    case "delivery_view":
      return ops.deliveryView(ctx, args as string)
    case "receipt_outcome":
      return await ops.receiptOutcome(ctx, args as ops.ReceiptOutcomeRequest)
    case "receipt_outcomes":
      return await ops.receiptOutcomes(ctx, args as readonly ops.ReceiptOutcomeRequest[])
    case "refusal_notices":
      return ops.refusalNotices(ctx, args as number)
    case "claim_refusal_notice":
      return await ops.claimRefusalNotice(ctx, args as Parameters<typeof ops.claimRefusalNotice>[1])
    case "remote_receipt":
      return receipts.remoteReceipt(ctx, args as Parameters<typeof receipts.remoteReceipt>[1])
    case "reconcile_remote_receipt":
      return await receipts.reconcileRemoteReceipt(ctx, args as receipts.ReconcileRemoteReceiptRequest)
    case "list":
      return ops.listDeliveries(ctx, args as Parameters<typeof ops.listDeliveries>[1])
    case "is_referenced":
      return ops.isReferenced(ctx, args as string)
    case "open_claims":
      return ops.openClaims(ctx, (args as { readonly now: number }).now)
    case "backlogs":
      return readTargetBacklogs(ctx, args as Parameters<typeof readTargetBacklogs>[1])
    case "backlog_transfer":
      return await transferBacklog(ctx, args as BacklogTransferRequest)
    case "journal_mode":
      return ops.journalMode(ctx)
    case "stats":
      return ops.stats(ctx)
    case "tool_receipt_begin":
      return await receipts.toolReceiptBegin(ctx, args as Parameters<typeof receipts.toolReceiptBegin>[1])
    case "tool_receipt_settle":
      return await receipts.toolReceiptSettle(ctx, args as Parameters<typeof receipts.toolReceiptSettle>[1])
    case "tool_receipt_revise":
      return await receipts.toolReceiptRevise(ctx, args as Parameters<typeof receipts.toolReceiptRevise>[1])
    case "tool_receipt_release":
      return await receipts.toolReceiptRelease(ctx, args as Parameters<typeof receipts.toolReceiptRelease>[1])
    case "register_incarnation":
      return await ownership.registerIncarnation(ctx, args as Parameters<typeof ownership.registerIncarnation>[1])
    case "clear_endpoint":
      return await ownership.clearEndpoint(ctx, args as Parameters<typeof ownership.clearEndpoint>[1])
    case "session_owner":
      return ownership.sessionOwner(ctx, args as string)
    case "sessions_published_on":
      return ownership.sessionsPublishedOn(ctx, args as readonly string[])
    default:
      throw new Error(`unknown gateway store op: ${op}`)
  }
}

async function open(request: { readonly config: GatewayStoreConfig; readonly now: number }): Promise<unknown> {
  const { config } = request
  const root = gatewayRootDirectory(config.agent_dir)
  mkdirSync(join(root, "inbox"), { recursive: true, mode: 0o700 })
  chmodSync(root, 0o700)
  const path = gatewayDatabasePath(config.agent_dir)
  // Never open and close the database file outside SQLite: POSIX record locks belong to the process, so
  // closing ANY descriptor of the file drops every lock this process holds on it, the SHARED lock of each
  // other store already open here included. A foreign client then takes itself for the last connection
  // and deletes -wal and -shm on close under every live store. SQLite creates the file; the gateway
  // directory is already 0700 when it does, and the mode is narrowed right after.
  // The file actually opened, links resolved without opening it (a new store's directory, before SQLite creates the
  // file): the source-build guard checks this path, so a link moved after it was resolved cannot point the guard at
  // another store than the one migrated (#14622 review M9).
  const databasePath = existsSync(path) ? realpathSync(path) : join(realpathSync(dirname(path)), basename(path))
  const sqlite = await import("node:sqlite")
  connection = new sqlite.DatabaseSync(databasePath, { timeout: config.busy_timeout_ms }) as unknown as SqliteConnection
  chmodSync(databasePath, 0o600)
  const sql = new Sql(connection)
  sql.exec(`PRAGMA busy_timeout = ${Math.trunc(config.busy_timeout_ms)}`)
  // Two processes opening a brand-new store race for the WAL switch, which does not wait on
  // busy_timeout; the loser retries until the winner's switch is published, for at most the
  // store's lock-wait bound.
  const walStarted = Date.now()
  for (;;) {
    try {
      sql.exec("PRAGMA journal_mode = WAL")
      break
    } catch (error) {
      if (!isBusyError(error)) throw error
      const waited = Date.now() - walStarted
      if (waited + WAL_SWITCH_RETRY_MS > config.lock_wait_max_ms) {
        emit({ kind: "lock_wait_exceeded", op: "open", waited_ms: waited })
        throw lockWaitExceeded("open", waited, config.lock_wait_max_ms)
      }
      await delay(WAL_SWITCH_RETRY_MS)
    }
  }
  sql.exec("PRAGMA synchronous = FULL")
  for (const suffix of ["-wal", "-shm"]) if (existsSync(`${path}${suffix}`)) chmodSync(`${path}${suffix}`, 0o600)
  walFilesLost = watchWalFiles(path)
  walFilesLost()
  const self = {
    pid: process.pid,
    process_start_time: await processStartTime(process.pid),
    instance_id: config.instance_id,
    runtime_instance: config.runtime_instance,
  }
  context = {
    sql,
    config,
    databasePath,
    self,
    transcriptScans: createTranscriptScanCache(),
    stats: { writes: 0, marker_unlinks: 0, transactions: 0 },
    emit,
    hook: runHook,
    delay: (ms) => delay(ms),
  }
  try {
    await ops.migrate(context)
    extensions = new StoreExtensions(context)
    const legacy = await ops.migrateLegacyMailboxes(context, request.now)
    context.stats.writes = 0
    context.stats.transactions = 0
    context.stats.marker_unlinks = 0
    return { self, legacy_migrated: legacy }
  } catch (error) {
    // A failed open must not leave the store's database held: the caller's retry opens a fresh
    // worker, and a reader reopening the file must find it free. Roll back any half-open
    // transaction, close the connection, and only then let the error cross the worker boundary.
    // The parent terminates this worker when the init reply fails, so its lifetime ends here.
    try {
      connection.exec("ROLLBACK")
    } catch {
      // No transaction was open; the connection still closes.
    }
    try {
      connection.close()
    } finally {
      connection = undefined
      context = undefined
      emit({ kind: "store_closed" })
    }
    throw error
  }
}

async function runHook(name: "beforeDbCommit" | "afterDbCommit"): Promise<void> {
  const action = context?.config.test_hooks[name]
  if (action === undefined) return
  if (action === "throw") throw new Error(`gateway test hook ${name}`)
  if (action === "sigkill") {
    process.kill(process.pid, "SIGKILL")
    await new Promise<never>(() => undefined)
  }
  const released = new Promise<void>((resolve) => barriers.set(name, resolve))
  emit({ kind: "paused", hook: name })
  await released
}
