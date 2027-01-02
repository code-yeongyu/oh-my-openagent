import type {
  MemoryIdentity,
  ReflectionOutcome,
  ReflectionParkTransition,
  ReflectionReservationLockOptions,
  ReservedRun,
} from "@oh-my-opencode/memory-core"

import type { MemoryReceiptsPort, ReceiptWarn } from "../receipts-port"
import type { ReflectionReservationPort } from "./runner"
import type { ReflectionCompletionRecord } from "./completion"
import type { RunLivenessSeams } from "./run-liveness"

export interface ReservationStatePort extends ReflectionReservationPort {
  readState(options?: ReflectionReservationLockOptions): Promise<{
    readonly active?: ReservedRun
    readonly pending?: ReservedRun
  }>
  /** Promotes a lone `pending.json` that a CLI release left behind (DESIGN.r2 4.1b), under this process. */
  promotePending?(options?: ReflectionReservationLockOptions): Promise<ReservedRun | undefined>
  /** Moves a queued run that must never launch late aside (#15917); see `setAsideStaleQueue`. */
  setAsidePending?(
    isStale: (
      state: { readonly active?: ReservedRun; readonly pending?: ReservedRun },
      pendingWrittenAt: number | undefined,
    ) => Promise<boolean>,
    options?: ReflectionReservationLockOptions,
  ): Promise<ReservedRun | undefined>
}

export interface RunFinalizationContext extends RunLivenessSeams {
  readonly automaticRun?: {
    disabled(request: Pick<ReservedRun["request"], "trigger" | "origin">): boolean | "hold"
    warnHeld(reason: string): void
    logDisabled(runId: string, trigger: ReservedRun["request"]["trigger"]): void
  }
  readonly identity: MemoryIdentity
  readonly reservation: ReservationStatePort
  readonly launch?: (run: ReservedRun) => void
  readonly now: () => number
  readonly withWriterLock?: <T>(operation: () => Promise<T>) => Promise<T>
  readonly receipts?: MemoryReceiptsPort
  readonly warn?: ReceiptWarn
}

export interface ReservationRunResult {
  readonly runId: string
  readonly outcome: ReflectionOutcome | "abandoned_unknown"
  readonly reason?: string
  readonly detail?: string
  readonly completion?: ReflectionCompletionRecord
  readonly launch?: ReservedRun
  readonly park?: ReflectionParkTransition
  /** Held open by a dirty parent: no completion is recorded yet; `notice` is set on the first deferral only. */
  readonly integrationPending?: { readonly notice?: ReflectionCompletionRecord }
}

export interface DurableFinalizationDecision {
  readonly outcome: ReflectionOutcome
  readonly reason?: string
  readonly detail?: string
  readonly integrationSha?: string
  readonly droppedCount?: number
  readonly dropReason?: string
  readonly droppedPaths?: readonly string[]
  /** The supervisor died before publishing; its child's committed tip was validated and recovered. */
  readonly recoveredFromWorktree?: true
}
