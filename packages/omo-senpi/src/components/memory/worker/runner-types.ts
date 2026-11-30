import type {
  MemoryIdentity,
  ReflectionFailureSignal,
  ReflectionOutcome,
  ReflectionParkTransition,
  ReflectionTranscriptState,
  ReservedRun,
} from "@oh-my-opencode/memory-core"
import type { SenpiModelPort, SenpiModelRegistryPort } from "@oh-my-opencode/senpi-task"

import type { SenpiOmoConfigResult } from "../../config-resolution"
import type { ComponentLogger } from "../../../extension/types"
import type { ReflectionCompletionRecord, ReflectionLiveSession } from "./completion"
import type { ResolveAndPreflightMemoryLaunch } from "./memory-launch-preflight"
import type { ReflectionSessionModel, ReflectionThinkingLevel } from "./resolve-model"
import type { ReflectionSandbox } from "./spawn"

export interface ReflectionReservationLockOptions {
  readonly waitTimeoutMs?: number
}

export interface ReflectionReservationCompleteOptions extends ReflectionReservationLockOptions {
  readonly failure?: ReflectionFailureSignal
  readonly deferPending?: true
  readonly parkNeutral?: boolean
}

export interface ReflectionReservationPort {
  readState(options?: ReflectionReservationLockOptions): Promise<{ readonly active?: ReservedRun }>
  complete(
    runId: string,
    outcome: ReflectionOutcome,
    options?: ReflectionReservationCompleteOptions,
  ): Promise<{
    readonly outcome: ReflectionOutcome
    readonly launch?: ReservedRun
    readonly park?: ReflectionParkTransition
  }>
}

export interface ReflectionRunSettledResult {
  readonly runId: string
  readonly outcome: ReflectionOutcome
  readonly reason?: string
  readonly detail?: string
  readonly completion: ReflectionCompletionRecord
  readonly launch?: ReservedRun
  readonly park?: ReflectionParkTransition
  readonly integrationPending?: undefined
}

/** A dirty parent deferred the integration: the run keeps its reservation and records no completion yet. */
export interface ReflectionRunIntegrationPendingResult {
  readonly runId: string
  readonly outcome: "parent_dirty"
  readonly integrationPending: true
  readonly detail?: string
  /** The one parent_dirty notice, present only on the run's first deferral. */
  readonly notice?: ReflectionCompletionRecord
  readonly reason?: undefined
  readonly completion?: undefined
  readonly launch?: undefined
  readonly park?: undefined
}

export type ReflectionRunResult = ReflectionRunSettledResult | ReflectionRunIntegrationPendingResult

export interface ReflectionRunner {
  launch(request: ReservedRun): Promise<ReflectionRunResult>
}

export interface SenpiSubprocessRunnerOptions {
  readonly identity: MemoryIdentity
  readonly memoryRoot?: string
  readonly reservation: ReflectionReservationPort
  readonly logger?: ComponentLogger
  readonly resolveModelRegistry: () => SenpiModelRegistryPort<SenpiModelPort> | undefined
  readonly resolveSessionModel?: () => ReflectionSessionModel | undefined
  readonly resolveParentContextTokens?: () => number | undefined
  readonly resolveParentSessionFile?: () => string | undefined
  readonly resolveParentCacheReusable?: () => boolean
  readonly loadConfig?: (options?: { readonly cwd?: string }) => SenpiOmoConfigResult
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly deadlineMs?: number
  readonly terminationGraceMs?: number
  readonly maxOutputBytes?: number
  readonly sandbox?: ReflectionSandbox
  readonly liveSession?: () => ReflectionLiveSession | undefined
  readonly getTranscriptState?: (conversationId: string) => Promise<ReflectionTranscriptState>
  readonly now?: () => Date
  readonly senpiCommand?: string
  readonly senpiPrefixArgs?: readonly string[]
  readonly resolveAndPreflightLaunch?: ResolveAndPreflightMemoryLaunch
  readonly supervisorPath?: string
  readonly withWriterLock?: <T>(operation: () => Promise<T>) => Promise<T>
  readonly integrateAfterHistoryReplace?: boolean
}

export type ExecutionResult = {
  readonly outcome: ReflectionOutcome
  readonly reason?: string
  readonly detail?: string
  readonly model?: string
  readonly thinking?: ReflectionThinkingLevel
}
