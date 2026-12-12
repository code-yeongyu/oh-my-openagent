import type { RecoveryContext, RecoverableRecord, RecoveryPendingTerminalResult, InstalledDagRun } from "./recovery"
import type { DagJournal } from "./journal"
import type { DagRunRecordV1 } from "./manager"
import type { DagNodeId, DagNodeError } from "./types"
import { resetDagNodes } from "./node-retry"
import { recoverPausedDagChildren } from "./paused-child-recovery"
import { createDagScheduler } from "./scheduler"
import { dagRunResumedEvent } from "./events"

type InstallEffects = {
  journal(
    record: RecoverableRecord,
    errors: Map<DagNodeId, DagNodeError>,
    results: Map<DagNodeId, RecoveryPendingTerminalResult>,
  ): DagJournal<DagRunRecordV1> | Promise<DagJournal<DagRunRecordV1>>
  reconcile(
    journal: DagJournal<DagRunRecordV1>,
    outputs: Map<DagNodeId, string>,
    errors: Map<DagNodeId, DagNodeError>,
    results: Map<DagNodeId, RecoveryPendingTerminalResult>,
    tasks: Map<DagNodeId, string>,
    awaiting: Map<DagNodeId, string>,
  ): Promise<void>
  release(): void | Promise<void>
}

export async function installRecoveredDag(
  context: RecoveryContext,
  claimed: RecoverableRecord,
  effects: InstallEffects,
): Promise<Omit<InstalledDagRun, "release">> {
  try {
    if (claimed.pause?.reason === "user_stop" && context.pausedChildren !== undefined) {
      await recoverPausedDagChildren(
        {
          store: context.store,
          taskManager: context.taskManager,
          initialRecord: claimed,
          hostPid: context.hostPid,
          reservations: context.reservations,
          now: context.now,
        },
        context.pausedChildren,
      )
      claimed = context.store.readCheckpoint<RecoverableRecord>(claimed.runId) ?? claimed
    }
    const pendingErrors = new Map<DagNodeId, DagNodeError>()
    const pendingTerminalResults = new Map<DagNodeId, RecoveryPendingTerminalResult>()
    const opened = effects.journal(claimed, pendingErrors, pendingTerminalResults)
    const journal = opened instanceof Promise ? await opened : opened
    const reusedOutputs = new Map<DagNodeId, string>()
    const reattachedTasks = new Map<DagNodeId, string>()
    const awaitingRevival = new Map<DagNodeId, string>()
    const retryOnResume = claimed.retryOnResume
    if (retryOnResume !== undefined && retryOnResume.length > 0) {
      const reset = journal.transact(() => resetDagNodes(journal, retryOnResume))
      if (reset instanceof Promise) await reset
    }
    await effects.reconcile(
      journal,
      reusedOutputs,
      pendingErrors,
      pendingTerminalResults,
      reattachedTasks,
      awaitingRevival,
    )
    const installed = journal.transact(() => {
      const generation = journal.snapshot().generation + 1
      journal.append(dagRunResumedEvent({ generation }))
      return createDagScheduler({
        store: context.store,
        taskManager: context.taskManager,
        reservations: context.reservations,
        initialRecord: journal.snapshot(),
        ...(context.subscriberRing === undefined ? {} : { subscriberRing: context.subscriberRing }),
        ...(context.nodeSpawnPolicy === undefined ? {} : { nodeSpawnPolicy: context.nodeSpawnPolicy }),
        ...(reattachedTasks.size === 0 ? {} : { preAttachedTasks: reattachedTasks }),
        ...(awaitingRevival.size === 0 || context.pendingRevivals === undefined
          ? {}
          : { awaitingRevival: { tasks: awaitingRevival, revivals: context.pendingRevivals } }),
        ...(context.ancestry === undefined ? {} : { ancestry: context.ancestry }),
        ...(context.resumeCredential === undefined ? {} : { resumeCredential: context.resumeCredential }),
        now: context.now,
      })
    })
    const scheduler = installed instanceof Promise ? await installed : installed
    const settled = scheduler
      .run()
      // The lease leaves with the write that ends this host's holding (a terminal status or a pause),
      // never when the scheduler merely retires: a shutdown writes its pause after that (#15125).
      .then((record) => ({ runId: claimed.runId, kind: "resumed" as const, record, reusedOutputs }))
    return { kind: "installed", runId: claimed.runId, scheduler, settled }
  } catch (error) {
    const released = effects.release()
    if (released instanceof Promise) await released
    throw error
  }
}
