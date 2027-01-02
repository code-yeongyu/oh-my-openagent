import { randomUUID } from "node:crypto"
import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { basename, join } from "node:path"
import type { ChildModelRegistry } from "@oh-my-opencode/senpi-task"

import {
  FactsFailureStore,
  FactsQueue,
  GitMemoryRepo,
  buildDefaultSeedFiles,
  selectLaunchable,
  type FactsPayload,
  type FactsQueueEntry,
} from "@oh-my-opencode/memory-core"
import { hasFailureReader, readLaunchableFailures, type FactsFailureReadPort } from "./facts-launch-selection"
import { queueEntryTargets, type FactsFailurePort } from "./facts-failure-recording"
import { drainFactsLaunches } from "./facts-drain"
import { loadFactsRuntime } from "./facts-batch-apply"
import { FactsTerminalWrites } from "./facts-terminal-writes"
import { readFactsPeoplePayload } from "./facts-people-payload"
import { readFactsAgreementsPayload, resolveFactsAgreements } from "./facts-agreements"
import { resolveFactsModel } from "./facts-model"
import { resolveMemoryModelAfterRefresh } from "./model-resolution-recheck"
import { readRunJson } from "./worker/run-artifacts"

export type { FactsExtractorRunnerOptions, FactsLaunchResult } from "./facts-runner-types"
import type {
  FactsExtractorRunnerOptions,
  FactsLaunchResult,
  FactsModelSelection,
  FactsRunLedger,
} from "./facts-runner-types"
import { describe, FACTS_DEADLINE_MS, queueKeys, reserveFactsRunDir } from "./facts-run-storage"
import { createFactsRunMaintenance } from "./facts-run-maintenance"

export class FactsExtractorRunner {
  private readonly queue: FactsQueue
  private readonly now: () => Date
  private readonly terminal: FactsTerminalWrites
  private readonly failureReader: FactsFailureReadPort
  private readonly maintenance: ReturnType<typeof createFactsRunMaintenance>
  private activeLaunch: Promise<FactsLaunchResult> | undefined
  private activeCancel: (() => void) | undefined
  private activeAbort: AbortController | undefined
  private readonly activeReconciles = new Map<Promise<FactsLaunchResult>, AbortController>()

  constructor(private readonly options: FactsExtractorRunnerOptions) {
    this.queue = options.queue ?? new FactsQueue({ identityPaths: options.identity.paths })
    this.now = options.now ?? (() => new Date())
    const store = new FactsFailureStore({ identityPaths: options.identity.paths, now: this.now })
    const failures: FactsFailurePort = options.failures ?? store
    // A recording double that cannot read falls back to the durable store: gating must never
    // be answered by a seam that does not know the real ledger.
    this.failureReader = hasFailureReader(failures) ? failures : store
    this.terminal = new FactsTerminalWrites({
      failures,
      now: this.now,
      markConsumed: (entries) => this.queue.markConsumed(entries),
      receiptsDir: options.identity.paths.runtime,
      ...(options.writeTerminalSentinel === undefined ? {} : { write: options.writeTerminalSentinel }),
      ...(options.removeRunArtifact === undefined ? {} : { remove: options.removeRunArtifact }),
      ...(options.logger === undefined ? {} : { warn: (message, fields) => options.logger?.warn(message, fields) }),
    })
    this.maintenance = createFactsRunMaintenance(options, this.terminal, this.now)
  }

  async launchPending(signal?: AbortSignal, selection?: FactsModelSelection): Promise<FactsLaunchResult> {
    if (signal?.aborted === true) return { status: "skipped" }
    if (this.activeLaunch !== undefined) return { status: "active" }
    const captured = selection ?? {
      registry: this.options.resolveModelRegistry(),
      sessionModel: this.options.resolveSessionModel?.(),
    }
    // The drain owns its own abort so cancelActive() stops the loop between attempts too: without it a
    // cancel landing after one batch finished (or before the next child published its cancel) let the
    // drain launch, finalize and write into a runtime tree its owner had already released (#13319).
    const abort = new AbortController()
    const owned = signal === undefined ? abort.signal : AbortSignal.any([signal, abort.signal])
    const operation = drainFactsLaunches(() => this.launchPendingOnce(captured, owned), owned)
    this.activeLaunch = operation
    this.activeAbort = abort
    try {
      return await operation
    } finally {
      if (this.activeLaunch === operation) {
        this.activeLaunch = undefined
        this.activeCancel = undefined
        this.activeAbort = undefined
      }
    }
  }

  /**
   * Stops the in-flight child AND every reconcile still in flight, then waits for them. A
   * reconcile is detached at bind (`fire("reconcile")`), so without this a shutdown could release
   * the identity while the reconcile's remaining steps still write into its runtime tree - for a
   * transient run (#7765) that recreates the directories finalize has just removed.
   */
  async cancelActive(): Promise<void> {
    for (const abort of this.activeReconciles.values()) abort.abort()
    this.activeAbort?.abort()
    this.activeCancel?.()
    await Promise.allSettled([...this.activeReconciles.keys(), this.activeLaunch])
  }

  async reconcilePending(signal?: AbortSignal): Promise<FactsLaunchResult> {
    const abort = new AbortController()
    const operation = this.reconcilePendingOnce(
      signal === undefined ? abort.signal : AbortSignal.any([signal, abort.signal]),
    )
    this.activeReconciles.set(operation, abort)
    try {
      return await operation
    } finally {
      this.activeReconciles.delete(operation)
    }
  }

  private async reconcilePendingOnce(signal: AbortSignal): Promise<FactsLaunchResult> {
    const active = await this.maintenance.reconcile()
    if (active) return { status: "active" }
    if (signal.aborted) return { status: "skipped" }
    return { status: "empty" }
  }

  private async launchPendingOnce(
    modelSelection: FactsModelSelection,
    signal?: AbortSignal,
  ): Promise<FactsLaunchResult> {
    const isAborted = (): boolean => signal?.aborted === true
    if (isAborted()) return { status: "skipped" }
    if (await this.maintenance.reconcile()) return { status: "active" }
    const pending = await this.queue.listPending()
    if (isAborted()) return { status: "skipped" }
    if (pending.length === 0) return { status: "empty" }
    const ledger = await readLaunchableFailures(this.failureReader, (message, fields) =>
      this.options.logger?.warn(message, fields),
    )
    if (!ledger.ok || isAborted()) return { status: "skipped" }
    const selection = selectLaunchable(pending, ledger.failures, this.now())
    if (selection.selected.length === 0) return { status: "empty" }
    const runtime = await loadFactsRuntime().catch((error: unknown) => {
      this.options.logger?.warn("facts launch deferred until the memory runtime loads", { error: describe(error) })
    })
    if (!runtime || isAborted()) return { status: "skipped" }
    const claimId = randomUUID()
    const entries = await this.queue.claim(selection.selected, claimId)
    if (entries.length === 0) return { status: "active" }
    try {
      return await this.launchClaimed(entries, claimId, modelSelection, runtime.factsRun, isAborted)
    } finally {
      await this.queue.releaseClaim(entries, claimId)
    }
  }

  private async launchClaimed(
    entries: readonly FactsQueueEntry[],
    claimId: string,
    modelSelection: FactsModelSelection,
    runtime: typeof import("./facts-run-runtime"),
    isAborted: () => boolean,
  ): Promise<FactsLaunchResult> {
    const { selectCappedFactsBatch, admitOversizedFacts, classifyOversizePayload, launchFactsInProcess } = runtime
    const loaded = this.options.loadConfig()
    const deadlineMs = this.options.deadlineMs ?? FACTS_DEADLINE_MS
    const modelRegistry = modelSelection.registry
    const resolution = await resolveMemoryModelAfterRefresh({
      resolve: () =>
        resolveFactsModel(loaded.config, modelRegistry, modelSelection.sessionModel, this.options.identity.id),
      registry: modelRegistry,
      ...(this.options.env === undefined ? {} : { env: this.options.env }),
      warn: (message, details) => this.options.logger?.warn(message, details),
    })
    const childModelRegistry = isChildModelRegistry(modelRegistry) ? modelRegistry : undefined
    if (
      childModelRegistry === undefined ||
      resolution.kind === "category_unavailable" ||
      resolution.source !== undefined
    ) {
      const cause = resolution.kind === "category_unavailable" ? resolution.cause : resolution.source
      this.options.logger?.warn("facts extraction skipped: no usable user-selected model", { cause })
      return { status: "skipped" }
    }

    const repo = new GitMemoryRepo({ dir: this.options.identity.paths.repo, agentId: this.options.identity.id })
    if (!existsSync(join(repo.dir, ".git"))) await repo.init({ seedFiles: buildDefaultSeedFiles() })
    const people = await readFactsPeoplePayload(repo.dir)
    const base = {
      version: 1,
      agreementEventVersion: 1,
      identity: this.options.identity.id,
      today: this.now().toISOString().slice(0, 10),
      ...people,
    } as const
    const now = this.now()
    const { findModelReference } = await import("#omo-task-runtime")
    const model = () => findModelReference(childModelRegistry, resolution.model)
    const agreements = await readFactsAgreementsPayload(
      repo,
      resolveFactsAgreements(loaded.config, this.options.identity.id),
      { envelope: base, entries, model, now },
    )
    const envelope = { ...base, ...agreements.payload }
    const capped = selectCappedFactsBatch({ entries, envelope, now })
    const oversizedModel = capped.oversized.length === 0 ? undefined : model()
    const admitted = capped.envelopeOversized
      ? []
      : capped.oversized.filter((entry) => admitOversizedFacts({ ...envelope, entries: [entry] }, oversizedModel))
    const envelopeRefused = await classifyOversizePayload({
      terminal: this.terminal,
      envelope,
      oversized: capped.oversized.filter((entry) => !admitted.includes(entry)),
      pending: entries,
      envelopeOversized: capped.envelopeOversized,
      ...(this.options.createPreflightId === undefined ? {} : { createFailureId: this.options.createPreflightId }),
      warn: (message, fields) => this.options.logger?.warn(message, fields),
    })
    if (envelopeRefused) return { status: "skipped" }
    const batch: readonly FactsQueueEntry[] = capped.selected.length > 0 ? capped.selected : admitted.slice(0, 1)
    if (batch.length === 0) {
      this.options.logger?.warn("facts batch selection carried nothing within the payload cap", {
        pending: entries.length,
        oversized: capped.oversized.length,
      })
      return { status: "empty" }
    }
    await this.queue.releaseClaim(
      entries.filter((entry) => !batch.includes(entry)),
      claimId,
    )
    const batchId = (this.options.createBatchId ?? randomUUID)()
    const launchedAt = this.now().getTime()
    if (isAborted()) return { status: "skipped" }
    const runDir = await reserveFactsRunDir({
      factsDir: this.options.identity.paths.facts,
      locksDir: this.options.identity.paths.locks,
      entries: batch,
      batchId,
      launchedAt,
      deadlineMs,
      terminationGraceMs: this.options.terminationGraceMs,
      receiptsDir: this.options.identity.paths.runtime,
      warn: (message, fields) => this.options.logger?.warn(message, fields),
    })
    if (runDir === undefined) return { status: "active" }
    const runId = basename(runDir)
    const payload: FactsPayload = { ...envelope, entries: batch }
    if (isAborted()) {
      // Reservation already published "launched". No child owns the run yet.
      await this.abandonCancelledRun(runDir, runId)
      return { status: "skipped" }
    }
    try {
      const cancelled = await launchFactsInProcess({
        runId,
        runDir,
        childWorkDir: this.options.identity.paths.childWork,
        transcripts: this.options.identity.paths.transcripts,
        agreementCapacity: agreements.capacity,
        payload,
        oversized: capped.selected.length === 0,
        resolution,
        modelRegistry: childModelRegistry,
        options: this.options,
        env: this.options.env ?? process.env,
        configSources: loaded.sources,
        batchId,
        queued: queueKeys(batch),
        launchedAt,
        deadlineMs,
        onState: (state) => {
          this.activeCancel = state.cancel
          // A cancel that arrived before this child published its handle must still reach it.
          if (isAborted()) state.cancel?.()
        },
      })
      if (cancelled) return await this.abandonCancelledRun(runDir, runId)
    } catch (error) {
      await this.terminal.fail({
        runDir,
        runId,
        batchId,
        targets: queueEntryTargets(batch),
        reason: "child_exit",
        detail: describe(error),
      })
      return { status: "failed", runId }
    }
    return this.maintenance.finalize(runDir, repo)
  }

  private async abandonCancelledRun(runDir: string, runId: string): Promise<FactsLaunchResult> {
    const ledger = await readRunJson<FactsRunLedger>(join(runDir, "ledger.json"))
    await this.terminal.abandon(runDir, ledger, "session_shutdown")
    return { status: "failed", runId }
  }
}

function isChildModelRegistry(value: unknown): value is ChildModelRegistry {
  return (
    value !== null &&
    typeof value === "object" &&
    "getProviderAuth" in value &&
    typeof value.getProviderAuth === "function"
  )
}
