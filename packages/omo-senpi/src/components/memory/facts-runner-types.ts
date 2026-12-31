import type { FactsApplyRecovery, FactsQueue, MemoryIdentity } from "@oh-my-opencode/memory-core"
import type {
  CreateChildSession,
  InProcessRunnerLike,
  SenpiModelPort,
  SenpiModelRegistryPort,
} from "@oh-my-opencode/senpi-task"

import type { ComponentLogger } from "../../extension/types"
import type { SenpiOmoConfigResult } from "../config-resolution"
import type { FactsFailurePort, FactsQueuedKey } from "./facts-failure-recording"
import type { ReflectionSessionModel } from "./worker/resolve-model"

export type FactsLaunchResult =
  | { readonly status: "empty" | "active" | "skipped" }
  | { readonly status: "committed"; readonly runId: string; readonly sha: string }
  | { readonly status: "no_facts" | "failed" | "parent_dirty"; readonly runId: string }

/**
 * One launch attempt as the drain sees it. `localRejectionConversationIds` is set ONLY when the
 * failure is positively classified as local to those conversations' batch (a deterministic
 * rejection such as secret-like content, a deterministically invalid extraction, or the
 * oversized-input guard), its failure record is already persisted, and the claim is released
 * before the drain reads it (#18239). Generic child exits, I/O failures, shared infrastructure
 * failures, corrupt ledgers, cancellation
 * and ownership conflicts never carry it, so they still stop the drain.
 */
export interface FactsLaunchAttempt {
  readonly result: FactsLaunchResult
  readonly localRejectionConversationIds?: readonly string[]
}

/** The one extra selection after a local rejection: independent work only. */
export interface FactsDrainConstraint {
  readonly excludeConversationIds: readonly string[]
}

export interface FactsModelSelection {
  readonly registry: SenpiModelRegistryPort<SenpiModelPort> | undefined
  readonly sessionModel: ReflectionSessionModel | undefined
}

export interface FactsExtractorRunnerOptions {
  readonly identity: MemoryIdentity
  readonly cwd: string
  readonly queue?: FactsQueue
  readonly loadConfig: () => SenpiOmoConfigResult
  readonly resolveModelRegistry: () => SenpiModelRegistryPort<SenpiModelPort> | undefined
  readonly resolveSessionModel?: () => ReflectionSessionModel | undefined
  readonly logger?: ComponentLogger
  readonly env?: NodeJS.ProcessEnv
  readonly deadlineMs?: number
  readonly terminationGraceMs?: number
  readonly now?: () => Date
  readonly createBatchId?: () => string
  readonly withWriterLock?: <T>(operation: () => Promise<T>, attempt: number) => Promise<T>
  readonly retryDelay?: (attempt: number, delayMs: number) => Promise<void>
  readonly random?: () => number
  /** Failure-streak ledger seam; defaults to the durable `FactsFailureStore`. */
  readonly failures?: FactsFailurePort
  /** Terminal sentinel write seam; tests use it to crash inside the ordering window. */
  readonly writeTerminalSentinel?: (path: string, value: unknown) => Promise<void>
  /** Post-sentinel artifact deletion seam; tests observe the ordering and inject failures. */
  readonly removeRunArtifact?: (path: string) => Promise<void>
  readonly createPreflightId?: () => string
  readonly createSession?: CreateChildSession
  readonly createRunner?: (options: { readonly createSession?: CreateChildSession }) => InProcessRunnerLike
}

export interface FactsRunLedger {
  readonly version: 1
  readonly runId: string
  readonly attempt?: number
  readonly model?: string
  readonly thinking?: string
  readonly kind: "facts"
  readonly startedAt: string
  readonly hardDeadlineAt: number
  readonly terminationGraceMs: number
  readonly deadlineAt: number
  readonly batchId: string
  readonly queued: readonly FactsQueuedKey[]
  readonly headBeforeApply?: string
  readonly applyRecovery?: FactsApplyRecovery
  readonly pid?: number
  readonly processStart?: string | null
  readonly childPid?: number
  readonly childProcessStart?: string | null
}

export interface FactsFinalRecord {
  readonly version: 1
  readonly runId: string
  readonly outcome: "committed" | "no_facts" | "failed" | "parent_dirty"
  readonly sha?: string
}
