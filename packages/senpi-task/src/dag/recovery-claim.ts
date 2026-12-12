// The claim: whether a session may take a paused or interrupted run over. It goes through the one
// acquisition (`run-acquisition.ts`): eligibility on the fresh record under the run lock, the holder
// rule, this process's per-run reservation (held until the caller adopts or abandons the run), then
// the lease (#15125).
import type { RecoverableRecord, RecoveryContext } from "./recovery"
import {
  acquireDagRunAsync,
  dagRunEligibility,
  decideDagRun,
  type DagRunAcquisition,
  type DagRunAcquisitionRequest,
  type DagRunHeld,
} from "./run-acquisition"
import { observeChildOwners, type DagRunHolderProbe } from "./run-lease"
import type { DagRunId } from "./types"

export type ClaimedRun =
  | { readonly kind: "claimed"; readonly record: RecoverableRecord; readonly release: () => void }
  | { readonly kind: "skipped"; readonly reason: "foreign_session" | "not_paused" | "busy" }
  | ({ readonly kind: "skipped"; readonly reason: "live_lease" } & Omit<DagRunHeld, "kind">)

// Only an immediate fork source can be adopted, and its recorded holder must still prove
// abandonment. Missing holders and live foreign processes remain protected.
export async function claimOrphanedRun(
  context: RecoveryContext,
  runId: DagRunId,
  sourceSessionId: string,
  parentSessionId: string,
): Promise<ClaimedRun> {
  const recordedHolder = (fresh: RecoverableRecord) => fresh.leaseHolderPid ?? fresh.previousLeaseHolderPid
  const acquired = await claimRun(context, runId, (probe) => ({
    operation: "recovery",
    probe,
    reservations: context.reservations,
    eligible: dagRunEligibility.forkSourceAdoption(sourceSessionId),
    holder: (fresh) => {
      const holder = recordedHolder(fresh)
      return holder !== undefined && holder !== probe.hostPid && probe.isProcessAlive(holder) ? holder : undefined
    },
    // Re-home fully: parent AND root move to the adopter so children spawned after the resume
    // carry live ancestry, matching what a fresh start records (the dag tool wires root = session).
    claim: (fresh) => ({ ...fresh, parentSessionId, rootSessionId: parentSessionId }),
  }))
  if (acquired.kind !== "not_eligible") return claimOutcome(context, acquired)
  return { kind: "skipped", reason: acquired.record.status === "paused" ? "foreign_session" : "not_paused" }
}

/** Automatic recovery never takes a run the user stopped; the user's Resume takes exactly its Stop. */
export type ClaimMode = { readonly kind: "automatic" } | { readonly kind: "resume"; readonly pauseSeq: number }

/**
 * The holder rule judges a node child's owner by its start too. Owner observation and process
 * liveness checks happen outside the journal lock so commits can continue while they run.
 */
export function claimPausedRun(
  context: RecoveryContext,
  runId: DagRunId,
  parentSessionId: string,
  mode: ClaimMode,
): ClaimedRun | Promise<ClaimedRun> {
  return claimObserved(context, runId, parentSessionId, mode)
}

async function claimObserved(
  context: RecoveryContext,
  runId: DagRunId,
  parentSessionId: string,
  mode: ClaimMode,
): Promise<ClaimedRun> {
  // A host that dies without its shutdown pause (kill, crash, power loss) leaves the run `running`.
  // With no scheduler for it in this process it is as stopped as a paused run and is claimed the
  // same way; nothing else would ever fold its children or start its dependents. Our own pid is
  // always alive to a signal-0 probe, so for a run this host recorded the only holder that can still
  // matter is a scheduler registered in this process (same-runtime pause + re-attach).
  const heldHere = (): boolean | undefined => context.isRunHeldInProcess?.(runId)
  const acquired = await claimRun(context, runId, (probe) => ({
    operation: mode.kind === "resume" ? "resume" : "recovery",
    probe,
    reservations: context.reservations,
    eligible:
      mode.kind === "resume"
        ? dagRunEligibility.userResume(parentSessionId, mode.pauseSeq, heldHere)
        : dagRunEligibility.automaticRecovery(parentSessionId, heldHere),
  }))
  if (acquired.kind !== "not_eligible") return claimOutcome(context, acquired)
  const fresh = acquired.record
  if (fresh.parentSessionId !== parentSessionId) return { kind: "skipped", reason: "foreign_session" }
  if (fresh.status === "paused" && heldHere() === true) {
    return { kind: "skipped", reason: "live_lease", holderPid: context.hostPid }
  }
  return { kind: "skipped", reason: "not_paused" }
}

function claimRun(
  context: RecoveryContext,
  runId: DagRunId,
  request: (probe: DagRunHolderProbe) => DagRunAcquisitionRequest<RecoverableRecord>,
): Promise<DagRunAcquisition<RecoverableRecord>> {
  // Match the uncontended acquisition's ordering. Only a stamped owner observation or a
  // contended journal leaves this coordination lock held across a scheduling turn.
  type Acquisition = DagRunAcquisition<RecoverableRecord>
  const attempt = (): Acquisition | Promise<Acquisition> => {
    const observed = context.store.readCheckpoint<RecoverableRecord>(runId)
    if (observed === null) return { kind: "missing" }

    const acquire = (): Acquisition | Promise<Acquisition> => {
      const alive = new Map<number, boolean>()
      decideDagRun(
        observed,
        request({
          ...context,
          isProcessAlive(pid) {
            const known = alive.get(pid)
            if (known !== undefined) return known
            const result = context.isProcessAlive(pid)
            alive.set(pid, result)
            return result
          },
        }),
      )

      // Recheck eligibility and ownership on the fresh checkpoint inside the journal lock. A
      // newly observed PID holds the run conservatively until we can probe it with the lock free.
      let unobservedHolder = false
      const acquiring = acquireDagRunAsync(
        context.store,
        runId,
        request({
          ...context,
          isProcessAlive(pid) {
            const known = alive.get(pid)
            if (known !== undefined) return known
            unobservedHolder = true
            return true
          },
        }),
      )
      const finish = (acquired: Acquisition): Acquisition | Promise<Acquisition> =>
        acquired.kind === "held" && unobservedHolder ? Promise.resolve().then(attempt) : acquired
      return acquiring instanceof Promise ? acquiring.then(finish) : finish(acquiring)
    }

    const observing = observeChildOwners(context, observed)
    return observing === undefined ? acquire() : observing.then(acquire)
  }
  return context.store.withRunCoordinationLock(runId, attempt)
}

function claimOutcome(
  context: RecoveryContext,
  acquired: Exclude<DagRunAcquisition<RecoverableRecord>, { readonly kind: "not_eligible" }>,
): ClaimedRun {
  switch (acquired.kind) {
    case "acquired":
      return { kind: "claimed", record: acquired.record, release: () => acquired.reservation?.release() }
    case "held": {
      const { kind: _held, ...holder } = acquired
      return { kind: "skipped", reason: "live_lease", ...holder }
    }
    case "busy":
      // Another operation of this process is installing or mutating the run: ask again once it releases it.
      return { kind: "skipped", reason: "busy" }
    case "missing":
      return { kind: "skipped", reason: "not_paused" }
  }
}
