import type { DagFileStore } from "@oh-my-opencode/senpi-task/dag"

import type { ComponentLogger } from "../../extension/types"

// Retention is configured in whole days. One sweep per day bounds the extra wait to one day
// without walking every checkpoint on a widget repaint or an idle runtime's hourly tick.
const SWEEP_PERIOD_MS = 24 * 60 * 60 * 1000

export type DagRetentionSweepOptions = {
  readonly schedule?: (sweep: () => void) => void | (() => void)
  readonly repeat?: (sweep: () => void, periodMs: number) => () => void
}

export type DagRetentionSweepDeps = {
  readonly logger: ComponentLogger
  readonly retentionSweep?: DagRetentionSweepOptions
}

function deferPastSessionStart(sweep: () => void): () => void {
  const handle = setTimeout(sweep, 0)
  handle.unref()
  return () => clearTimeout(handle)
}

function repeatSweep(sweep: () => void, periodMs: number): () => void {
  const handle = setInterval(sweep, periodMs)
  handle.unref()
  return () => clearInterval(handle)
}

/**
 * Reclaims terminal runs past `task.dag.retention_days`. The store decides what is expired; this
 * seam decides WHEN, and swallows failures because a stale checkpoint must never fail a session.
 */
export function scheduleDagRetentionSweep(store: DagFileStore, deps: DagRetentionSweepDeps): () => void {
  const schedule = deps.retentionSweep?.schedule ?? deferPastSessionStart
  const repeat = deps.retentionSweep?.repeat ?? repeatSweep
  const sweep = () => {
    try {
      const pruned = store.pruneExpired(undefined, (runId, error) => {
        deps.logger.warn(`DAG retention failed for ${runId}: ${error instanceof Error ? error.message : String(error)}`)
      })
      if (pruned.length > 0) deps.logger.info(`DAG retention reclaimed ${pruned.length} expired run(s)`)
    } catch (error) {
      deps.logger.warn(`DAG retention sweep failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const cancelStartup = schedule(sweep)
  const cancelInterval = repeat(sweep, SWEEP_PERIOD_MS)
  return () => {
    cancelStartup?.()
    cancelInterval()
  }
}
