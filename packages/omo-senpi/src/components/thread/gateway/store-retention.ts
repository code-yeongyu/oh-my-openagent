/**
 * Retention for the tables nothing else prunes. Runs inside a write transaction the store already
 * takes (an enqueue, a tool receipt admission), never at open, so opening a current store
 * still takes no write lock. Each statement deletes at most `RETENTION_SWEEP_BATCH` rows, and the
 * receipts one call deletes - the expired receipt under its own key included - stay within one batch
 * in total; a sweep that hit a batch bound makes the next sweep due at once, any other sweep waits
 * `RETENTION_SWEEP_INTERVAL_MS`. Nothing an open claim or a live receipt still reads is deleted.
 */
import {
  DELIVERY_RETENTION_MS,
  PAIR_BUCKET_BURST,
  PAIR_BUCKET_REFILL_MS,
  RETENTION_SWEEP_BATCH,
  RETENTION_SWEEP_INTERVAL_MS,
} from "./constants"
import type { Sql } from "./sql"
import { refuseExpiredQueued, type StoreContext, unlinkMarker, write } from "./store-ops"

/** Keyed by the connection: an extension call joins core operations through a derived context. */
const nextSweepDue = new WeakMap<Sql, number>()

export type RetentionSweep = {
  readonly expired_queued: number
  readonly receipts: number
  readonly deliveries: number
  readonly causal_edges: number
  readonly causal_roots: number
  readonly rate_buckets: number
  readonly session_meta: number
}

/**
 * Clears the expired receipt under one key, so a call can reuse a key whose receipt outlived its
 * retention. Answers how many rows it deleted: the caller passes that to `sweepRetentionIfDue`, which
 * counts it against the call's receipt batch.
 */
export function deleteExpiredReceipt(
  ctx: StoreContext,
  key: { readonly principal: string; readonly operation: string; readonly idempotency_key: string | Uint8Array },
  now: number,
): number {
  return write(
    ctx,
    "DELETE FROM receipts WHERE principal = ? AND operation = ? AND idempotency_key = ? AND expires_at <= ?",
    [key.principal, key.operation, key.idempotency_key, now],
  )
}

/**
 * Runs one bounded sweep when one is due; call it inside an open write transaction. `receiptsDeleted`
 * is what the call already deleted from `receipts` (`deleteExpiredReceipt`): the receipt sweep takes
 * only the rest of the batch, and a batch used up that way still makes the next sweep due at once.
 * Returns a `commit` callback so callers unlink expired wake markers and advance `nextSweepDue`
 * only after the enclosing SQLite transaction commits (#17153).
 */
export function sweepRetentionIfDue(
  ctx: StoreContext,
  now: number,
  receiptsDeleted = 0,
): { readonly sweep: RetentionSweep; readonly commit: () => void } | null {
  if (now < (nextSweepDue.get(ctx.sql) ?? Number.NEGATIVE_INFINITY)) return null
  const { sweep, expired } = runRetentionSweep(ctx, now, Math.max(RETENTION_SWEEP_BATCH - receiptsDeleted, 0))
  const full =
    sweep.receipts + receiptsDeleted >= RETENTION_SWEEP_BATCH ||
    Object.values(sweep).some((count) => count >= RETENTION_SWEEP_BATCH)
  const nextDue = full ? now : now + RETENTION_SWEEP_INTERVAL_MS
  return {
    sweep,
    commit: () => {
      const committedCtx = ctx.afterCommit === undefined ? ctx : { ...ctx, afterCommit: undefined }
      for (const gone of expired) unlinkMarker(committedCtx, gone.target_durable_id, gone.delivery_id)
      nextSweepDue.set(ctx.sql, nextDue)
    },
  }
}

export function sweepRetention(ctx: StoreContext, now: number, receiptBatch = RETENTION_SWEEP_BATCH): RetentionSweep {
  const { sweep, expired } = runRetentionSweep(ctx, now, receiptBatch)
  for (const gone of expired) unlinkMarker(ctx, gone.target_durable_id, gone.delivery_id)
  return sweep
}

function runRetentionSweep(
  ctx: StoreContext,
  now: number,
  receiptBatch: number,
): {
  readonly sweep: RetentionSweep
  readonly expired: readonly { readonly target_durable_id: string; readonly delivery_id: string }[]
} {
  const batch = RETENTION_SWEEP_BATCH
  // A target that is not running never reaches its own drain, the other place a queued row past its TTL is refused.
  const expired = refuseExpiredQueued(ctx, now, batch)
  // A receipt check clears only an expired receipt under its own key; the backlog goes here, a batch at a time.
  const receipts = write(
    ctx,
    "DELETE FROM receipts WHERE rowid IN (SELECT rowid FROM receipts WHERE expires_at <= ? LIMIT ?)",
    [now, receiptBatch],
  )
  // A terminal delivery a live receipt points at stays: the receipt's replay reads it.
  // Use an uncorrelated NOT IN with IS NOT NULL so SQLite materializes non-null delivery IDs once
  // (with a bloom filter) instead of scanning every receipt per candidate delivery under the write lock (#17148).
  const deliveries = write(
    ctx,
    "DELETE FROM deliveries WHERE delivery_id IN (SELECT d.delivery_id FROM deliveries d WHERE d.state IN ('applied', 'refused') AND d.updated_at <= ? AND d.delivery_id NOT IN (SELECT r.delivery_id FROM receipts r WHERE r.delivery_id IS NOT NULL) LIMIT ?)",
    [now - DELIVERY_RETENTION_MS, batch],
  )
  // An expired root is bookkeeping only (a continuation starts a fresh root), and edges are no longer
  // written; rows from older builds go here, and the root row goes once its edges are gone.
  const causalEdges = write(
    ctx,
    "DELETE FROM causal_edges WHERE rowid IN (SELECT e.rowid FROM causal_edges e JOIN causal_roots r ON r.root_id = e.root_id WHERE r.expires_at <= ? LIMIT ?)",
    [now, batch],
  )
  const causalRoots = write(
    ctx,
    "DELETE FROM causal_roots WHERE root_id IN (SELECT r.root_id FROM causal_roots r WHERE r.expires_at <= ? AND NOT EXISTS (SELECT 1 FROM causal_edges e WHERE e.root_id = r.root_id) LIMIT ?)",
    [now, batch],
  )
  // A bucket idle for a full refill holds the full burst, exactly what a missing bucket starts with.
  const rateBuckets = write(
    ctx,
    "DELETE FROM rate_buckets WHERE rowid IN (SELECT rowid FROM rate_buckets WHERE updated_at <= ? LIMIT ?)",
    [now - PAIR_BUCKET_BURST * PAIR_BUCKET_REFILL_MS, batch],
  )
  // A session's meta row (sequence counter, incarnation) is only read for its deliveries; once nothing references the session it is rebuilt on demand
  // (`allocateSeq` from MAX(seq), the incarnation at the session's next start).
  const sessionMeta = write(
    ctx,
    `DELETE FROM session_meta WHERE durable_id IN (SELECT m.durable_id FROM session_meta m WHERE
      m.incarnation IS NULL
      AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.target_durable_id = m.durable_id) LIMIT ?)`,
    [batch],
  )
  return {
    sweep: {
      expired_queued: expired.length,
      receipts,
      deliveries,
      causal_edges: causalEdges,
      causal_roots: causalRoots,
      rate_buckets: rateBuckets,
      session_meta: sessionMeta,
    },
    expired,
  }
}
