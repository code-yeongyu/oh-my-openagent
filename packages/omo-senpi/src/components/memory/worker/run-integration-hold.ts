import { join } from "node:path"

import { REFLECTION_ORPHAN_GRACE_MS } from "@oh-my-opencode/memory-core"

import { updateRunLedger } from "./run-artifacts"
import { ledgerCompletionRecord, resolveCompletionIdentity } from "./run-completion-record"
import type { ReservationRunResult, RunFinalizationContext } from "./run-finalization-types"
import type { ReservationRunLedger } from "./reservation-run-ledger"

export interface IntegrationHold {
  readonly kind: "integration_held"
  readonly detail?: string
  readonly firstDeferral: boolean
}

/**
 * A dirty parent is environmental (#15414): the run keeps its reservation, its validated branch and
 * worktree, and every later reconciliation pass retries only the integration, never the model run.
 * The hold is bounded by the orphan sweep's own grace for reflection leftovers, counted from the first
 * deferral; past it the caller settles `parent_dirty` through the normal failure path.
 */
export async function holdIntegration(
  context: RunFinalizationContext,
  runDir: string,
  ledger: ReservationRunLedger,
  detail: string | undefined,
): Promise<IntegrationHold | undefined> {
  const now = context.now()
  const deferredAt = ledger.integrationDeferredAt
  if (deferredAt !== undefined && now - deferredAt >= REFLECTION_ORPHAN_GRACE_MS) return undefined
  if (deferredAt === undefined) await updateRunLedger(join(runDir, "ledger.json"), { integrationDeferredAt: now })
  return {
    kind: "integration_held",
    ...(detail === undefined ? {} : { detail }),
    firstDeferral: deferredAt === undefined,
  }
}

export async function heldRunResult(
  context: RunFinalizationContext,
  runDir: string,
  ledger: ReservationRunLedger,
  hold: IntegrationHold,
): Promise<ReservationRunResult> {
  const decision = { outcome: "parent_dirty" as const, ...(hold.detail === undefined ? {} : { detail: hold.detail }) }
  const notice = hold.firstDeferral
    ? ledgerCompletionRecord({
        context,
        current: ledger,
        decision,
        identity: await resolveCompletionIdentity(runDir, ledger, (await context.reservation.readState()).active, null),
        finishedAt: new Date(context.now()).toISOString(),
        consecutiveFailures: 0,
      })
    : undefined
  return {
    runId: ledger.runId,
    ...decision,
    integrationPending: notice === undefined ? {} : { notice },
  }
}
