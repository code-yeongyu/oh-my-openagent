import type { InFlightReads, RecallCorpusCache } from "@oh-my-opencode/memory-core"
import type { ActiveHolderSeams } from "./reflection-stale-active"

import type { ComponentContext, ComponentLogger, SenpiExtensionAPI } from "../../extension/types"
import type { SenpiOmoConfigResult } from "../config-resolution"
import type { MemoryIdentityContext } from "./context"
import type { FactsExtractorRunnerOptions } from "./facts-runner"
import type { FactsExtractorPort } from "./facts-wiring"
import type { MemoryIdentityRuntime, MemoryIdentityRuntimeDeps } from "./identity-runtime"
import type { KibitzerChildStarterSeams } from "./kibitzer"
import type { MemoryMaintenance, MemoryMaintenanceOptions } from "./memory-maintenance"
import type { ShutdownDrainInput, ShutdownEvaluator } from "./shutdown-drain"
import type { GitRepoForStatus, refreshMemoryStatus } from "./status"
import type { MemoryFooterTimers } from "./status-live"
import type { SyncStatusReader } from "./sync-status-surface"

export interface MemorySessionStateLike {
  readonly context?: MemoryIdentityContext
  /** Set once the status footer has been attempted for this session, so it shows at most once. */
  memoryStatusAttempted?: boolean
}

export interface MemoryWiringOptions {
  readonly sessions: Map<string, MemorySessionStateLike>
  readonly loadConfig: (options: { readonly cwd?: string }) => SenpiOmoConfigResult
  readonly cwd: () => string
  readonly env: Record<string, string | undefined>
  readonly logger?: ComponentLogger
  readonly createRuntime?: (identity: MemoryIdentityContext, deps: MemoryIdentityRuntimeDeps) => MemoryIdentityRuntime
  readonly createFactsExtractor?: (options: FactsExtractorRunnerOptions) => FactsExtractorPort
  /** Background repo maintenance; tests substitute one whose in-flight pass they control. */
  readonly createMaintenance?: (options: MemoryMaintenanceOptions) => MemoryMaintenance
  /** The shared recall corpus cache; tests substitute one whose pending term-store save they control. */
  readonly createCorpusCache?: (logger: ComponentLogger | undefined) => RecallCorpusCache
  /** Resident Kibitzer child seams; tests and the live QA driver substitute a scripted child here. */
  readonly kibitzerChildStarter?: KibitzerChildStarterSeams
  readonly now?: () => number
  readonly refreshStatus?: typeof refreshMemoryStatus
  /** Injectable git seam for the bind-time footer and advisory reads; tests drive both through one repo. */
  readonly createGitRepo?: (repoPath: string) => GitRepoForStatus
  /** Injectable animation timers; tests drive frames without touching the wall clock. */
  readonly footerTimers?: MemoryFooterTimers
  /** Process-liveness and hostname seams for the stale reflection lock check (#10377). */
  readonly reflectionHolderSeams?: ActiveHolderSeams
  /** A sync principal's device name for the memory notice's "synced from"; production passes the sync runner's. */
  readonly deviceName?: (principal: string) => string | undefined
  /** A memory repository's sync status for the footer and its notice; production passes the sync runner's. */
  readonly syncStatus?: SyncStatusReader
  /** The memory work the session_shutdown drain awaits; the component passes the tracker its hooks register through. */
  readonly work?: InFlightReads
}

export interface MemoryWiring {
  registerStatic(pi: SenpiExtensionAPI, ctx: ComponentContext): void
  afterBind(pi: SenpiExtensionAPI, sessionId: string, identity: MemoryIdentityContext, eventCtx: unknown): Promise<void>
  flushSkillsUsage(): Promise<void>
  /** IC-10: bounded drain the session_shutdown handler awaits before the session is released. */
  onSessionShutdown(input: ShutdownDrainInput & { readonly eventCtx?: unknown }): Promise<void>
  /** IC-10: appends an evaluator run last on quit; unregistered is a no-op. */
  registerShutdownEvaluator(evaluator: ShutdownEvaluator): void
  /** Clears the memory status footer for the session behind this event context. */
  clearStatus(eventCtx: unknown): void
  /** The sync failure shown for a repository appeared, changed kind or cleared: redraw the footer and tell the person. */
  onSyncStatusChanged(repo: string): Promise<void>
  whenIdle(): Promise<void>
}

export type StatusUi = {
  setStatus(key: string, text?: string): void
  notify(message: string, level: "info" | "warning" | "error"): void
}
