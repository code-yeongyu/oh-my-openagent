import { existsSync, readdir } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import type { ReservedRun } from "@oh-my-opencode/memory-core"

import { emitMemoryReceipt } from "../receipts-port"
import { readRunJson } from "./run-artifacts"
import { disabledReason } from "./run-disabled"
import { isLauncherDead, launcherIsLocal } from "./run-liveness"
import type { ReconcileContext } from "./run-reconciliation"
import { parseReservationRunLedger } from "./reservation-run-ledger"

/** How long past its holder's lease a queued run may still launch; a reboot mid-run is recovered well inside it. */
const STALE_QUEUE_GRACE_MS = 24 * 60 * 60_000
const LAUNCH_WINDOW_MS = 60_000

/**
 * Disabled automatic dreams are set aside immediately. For all other requests,
 * a run queued behind a reservation whose holder is gone must not be replayed days later (#15917). Before
 * anything promotes `pending.json`, it is set aside (moved, never deleted, with a receipt) when either:
 * - the active reservation's launcher is proven dead on this machine (by the shared machine-aware ownership rule,
 *   launcherHostOwnership, as prelaunch release uses) and its lease (the launch window after
 *   `reservedAt`, extended to the run ledger's hard deadline) ended more than `STALE_QUEUE_GRACE_MS` ago; or
 * - no reservation is active, no run dir holds an unfinished run (no lease record of any kind, on any host), and
 *   `pending.json` was last written more than `STALE_QUEUE_GRACE_MS` ago.
 * A live, unprovable or other-host launcher, or any unfinished run, keeps the queue. An operator replays a set-aside
 * run on purpose by copying it back (worker/AGENTS.md). The active reservation itself is settled by the
 * rest of the pass as before; the triggers then request whatever the current state needs.
 */
export async function setAsideStaleQueue(context: ReconcileContext): Promise<"hold" | undefined> {
  let disabled: boolean | "hold" | undefined
  const setAside = await context.reservation.setAsidePending?.(
    async ({ active, pending }, pendingWrittenAt) => {
      disabled = pending && context.automaticRun?.disabled(pending.request)
      if (disabled) return disabled === true
      const now = context.now()
      if (active === undefined)
        return (
          pendingWrittenAt !== undefined &&
          now - pendingWrittenAt > STALE_QUEUE_GRACE_MS &&
          !(await hasUnfinishedRun(context.identity.paths.reflection))
        )
      const leaseEndedAt = await readLeaseEnd(context, active)
      if (leaseEndedAt === undefined || now - leaseEndedAt <= STALE_QUEUE_GRACE_MS) return false
      return (
        active.launcherPid !== undefined &&
        (await launcherIsLocal(context, active)) &&
        (await isLauncherDead(active.launcherPid, active.launcherProcessStart, context))
      )
    },
    context.deferOnSchedulerContention ? { waitTimeoutMs: 0 } : undefined,
  )
  if (setAside === undefined) return disabled === "hold" ? "hold" : undefined
  if (disabled) context.automaticRun?.logDisabled(setAside.runId, setAside.request.trigger)
  const { trigger, origin } = setAside.request
  await emitMemoryReceipt(
    context.identity.paths.runtime,
    {
      kind: trigger === "dream" ? "dream" : "reflection",
      runId: setAside.runId,
      trigger: origin ?? trigger,
      event: "abandoned",
      generation: new Date(context.now()).toISOString(),
      reason: disabled ? disabledReason(trigger) : "queue_stale",
    },
    context.receipts,
    context.warn,
  )
}

const TERMINAL_SENTINELS = ["final.json", "abandoned.json", "quarantined.json"]

async function hasUnfinishedRun(reflectionDir: string): Promise<boolean> {
  const runsDir = join(reflectionDir, "runs")
  const names = await readdir(runsDir).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  })
  return names.some(
    (name) => !name.startsWith(".") && !TERMINAL_SENTINELS.some((file) => existsSync(join(runsDir, name, file))),
  )
}

// A lease never ends before the launch window after `reservedAt`: a ledger left by an older generation of the same
// run id carries an earlier hard deadline that says nothing about this reservation.
async function readLeaseEnd(context: ReconcileContext, active: ReservedRun): Promise<number | undefined> {
  const reservedAt = active.reservedAt === undefined ? Number.NaN : Date.parse(active.reservedAt)
  if (!Number.isFinite(reservedAt)) return undefined
  const ledgerPath = join(context.identity.paths.reflection, "runs", active.runId, "ledger.json")
  if (!existsSync(ledgerPath)) return reservedAt + LAUNCH_WINDOW_MS
  try {
    const { hardDeadlineAt } = parseReservationRunLedger(await readRunJson<unknown>(ledgerPath))
    return Math.max(reservedAt + LAUNCH_WINDOW_MS, hardDeadlineAt)
  } catch {
    // An unreadable ledger proves no lease: the queue is kept and the pass quarantines the run as before.
    return undefined
  }
}
