import { pendingQuestionReceipts } from "./question-receipts"
import { activeToolNames } from "./capabilities"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"

import {
  InFlightReads,
  publicationNotice,
  publicationPending,
  createLockRecord,
  memoryWriterLockPath,
  withLock,
  MemoryBlockCache,
  migrateMemoryHooks,
  useMemoryHookMigration,
} from "@oh-my-opencode/memory-core"

import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { buildDreamTriggerWiring } from "./dream-runtime-wiring"
import { resolveMemorySettings } from "./identity-runtime"
import { createMemoryMaintenance } from "./memory-maintenance"
import { resolveAgentReflectionSettings } from "./reflection-settings"
import { encodeKibitzerSessionId } from "./kibitzer/observe-paths"
import { createMemoryNudgeWiring } from "./nudge-wiring"
import type { PalacePeopleOptions } from "./palace/people"
import { createShutdownDrain, type ShutdownDrainInput, type ShutdownEvaluator } from "./shutdown-drain"
import { type SkillsUsageTracker } from "./skills-usage"
import { type MemoryUsageTracker } from "./memory-usage"
import { createMemoryNoticeWiring } from "./memory-notice-wiring"
import { createConfiguredFactsApplier, publishSessionFactsApplier } from "./facts-apply-rpc"
import { createKibitzerComposition, type KibitzerComposition } from "./kibitzer"
import { createPressureDreamAdmission } from "./pressure-dream-admission"
import { systemPressureReached } from "./status"
import { createMemoryRecallWiring, createSharedRecallCorpusCache } from "./recall-wiring"
import { loadRecallStoreRuntime } from "./recall-store-runtime-loader"
import { memoryBlockBuild } from "./memory-block-build"
import type { MemoryIdentityContext } from "./context"
import { createProjectMemoryScope } from "./project-memory-nudge"
import { readUi, branchEntryCount, sessionIdFrom } from "./wiring-context"
import { createMemoryUserActivity } from "./user-activity"
import { logBindReconcileFailure } from "./bind-reconcile-log"
import { createMemoryReflectionLiveWiring, createReflectionCompletionApi } from "./wiring-reflection-live"
import { createMemoryRuntimeWiring } from "./wiring-runtime"
import { registerMemoryStatic } from "./wiring-static"
import { reconcileThroughStaleLockReaper, recoverStaleReflectionHolder } from "./reflection-stale-active"
import { runMemorySessionShutdown } from "./wiring-shutdown"
import type { MemoryCommandSettings } from "./commands/types"
import type { MemoryWiring, MemoryWiringOptions } from "./wiring-types"
import { availableMemoryHookChecker } from "./worker/spawn-supervisor-support"

export type { MemorySessionStateLike, MemoryWiring, MemoryWiringOptions } from "./wiring-types"

const PER_TURN_SETTLE_BUDGET_MS = 10_000

function boundedTurnSignal(signal: AbortSignal | undefined): AbortSignal {
  const budget = AbortSignal.timeout(PER_TURN_SETTLE_BUDGET_MS)
  return signal === undefined ? budget : AbortSignal.any([signal, budget])
}

export function createMemoryWiring(options: MemoryWiringOptions): MemoryWiring {
  // This process writes memory, so every repository it opens moves stale omo hooks forward before a commit (#12221),
  // with this engine's own checker, so a checker a hand-edited hook names cannot survive an upgrade.
  const fallbackLogged = new Set<string>()
  useMemoryHookMigration((repoDir) => {
    const checker = availableMemoryHookChecker()
    if (checker === undefined && !fallbackLogged.has(repoDir)) {
      fallbackLogged.add(repoDir)
      options.logger?.warn(
        "omo-senpi memory hooks keep the checker the installed hook names; the engine checker is missing",
        {
          repoDir,
        },
      )
    }
    migrateMemoryHooks(repoDir, checker === undefined ? {} : { checker })
  })
  // Persisted compiled blocks: a relaunch reads the block of a commit an earlier process compiled (the store ships
  // in the lazily loaded recall-store sidecar). Keyed by the build, so an upgrade never reads an older build's bytes.
  const blockBuild = memoryBlockBuild()
  const promptCache = new MemoryBlockCache(
    blockBuild === undefined
      ? {}
      : {
          store: loadRecallStoreRuntime,
          build: blockBuild,
          onStoreError: (error) =>
            options.logger?.warn("omo-senpi persisted memory block unavailable; compiling instead", {
              error: error instanceof Error ? error.message : String(error),
            }),
          onDegraded: ({ revision, reasons }) =>
            options.logger?.warn(
              "omo-senpi memory block compiled from incomplete git reads; used for this turn only, not persisted",
              {
                revision,
                reasons,
              },
            ),
        },
  )
  const promptPrebuild: { current?: (context: MemoryIdentityContext) => Promise<void> } = {}
  const work = options.work ?? new InFlightReads()
  const lastEventCtx: { current?: unknown } = {}
  const activeSession: { current?: string } = {}
  const userActivity = createMemoryUserActivity(options.env)
  const skillsUsageTrackersRef: { current: Map<string, SkillsUsageTracker> } = { current: new Map() }
  const memoryUsageTrackersRef: { current: Map<string, MemoryUsageTracker> } = { current: new Map() }
  const reflectionLive = createMemoryReflectionLiveWiring(options, activeSession, lastEventCtx)
  const staleLockNoticesShown = new Set<string>()
  const staleHolderReconciles = new Set<string>()
  // Session-start reconciliation runs once per session, so a holder that died after it would keep
  // the reflection lock for good (#10377). Each later turn settles a provably dead holder, and shows
  // a holder whose liveness cannot be proven once per session and run.
  const recoverStaleHolderAfterTurn = async (
    sessionId: string,
    identity: MemoryIdentityContext,
    eventCtx: unknown,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (!userActivity.has(sessionId) || !userActivity.hasReconciled(sessionId)) return
    let attemptedKey: string | undefined
    try {
      const recovery = await recoverStaleReflectionHolder({
        reflectionDir: identity.identityPaths.reflection,
        // Per turn: no deadline waits (DESIGN.r3 c.15); the 10 s bound is only an outer guard.
        reconcile: () => runtimeFor(identity).reconcile(boundedTurnSignal(signal), { waitPolicy: "none" }),
        // A holder that one reconciliation could not release is reported, not reconciled every turn.
        shouldReconcile: (runId) => {
          signal?.throwIfAborted()
          const key = `${sessionId}:${runId}`
          if (staleHolderReconciles.has(key)) return false
          attemptedKey = key
          return true
        },
        ...(options.reflectionHolderSeams === undefined ? {} : { seams: options.reflectionHolderSeams }),
      })
      signal?.throwIfAborted()
      if (resolveContext(sessionId) !== identity) return
      if (attemptedKey !== undefined) staleHolderReconciles.add(attemptedKey)
      if (recovery.notice === undefined || recovery.verdict.state === "none") return
      const key = `${sessionId}:${recovery.verdict.runId}`
      if (staleLockNoticesShown.has(key)) return
      staleLockNoticesShown.add(key)
      readUi(eventCtx)?.notify(recovery.notice, "warning")
    } catch (error) {
      signal?.throwIfAborted()
      options.logger?.warn("omo-senpi memory could not check the reflection lock holder", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const runtimeWiring = createMemoryRuntimeWiring(options, lastEventCtx, reflectionLive.currentSession, {
    onLaunch: reflectionLive.onReflectionLaunched,
    onLiveCompletion: reflectionLive.onLiveReflectionCompleted,
  })
  const { resolveContext, journalWiringFor, factsWiringFor, runtimeFor } = runtimeWiring

  const notices = new WeakMap<MemoryIdentityContext, string>()
  function reportPublication(identity: MemoryIdentityContext, eventCtx: unknown) {
    const notice = publicationNotice(identity.identityPaths.repo)
    const ui = readUi(eventCtx)
    if (!ui || notices.get(identity) === notice) return
    if (notice) ui.notify(notice, "warning")
    notices.set(identity, notice)
  }

  // The identity-wide recovery pass walks every run directory the identity kept, so it can outlast the settle
  // budget. Awaited on the turn end it cost every turn that budget and was cancelled before it could record
  // success, so the next turn started it again (#12355). It runs beside the turn instead: once per session,
  // cancelled only when the session is rebound or shut down, and the shutdown drain awaits the retired pass so a
  // durable transition it already admitted finishes. It is incremental: it returns at once while no run directory
  // or reservation file changed since a pass that left nothing to reconcile.
  // Off the turn's budget it waits for the reflection-scheduler lock rather than deferring: the settle's own status
  // reads hold that lock as it starts, and a deferred pass would still count as the session's one reconcile.
  const sessionReconciles = new Map<string, { readonly controller: AbortController; readonly done: Promise<void> }>()
  const startSessionReconcile = (sessionId: string, identity: MemoryIdentityContext): void => {
    if (sessionReconciles.has(sessionId)) return
    const controller = new AbortController()
    const { signal } = controller
    const done = userActivity
      .reconcileOnce(sessionId, async () => {
        try {
          // The reaper moves a torn active.lock aside first (reconciliation cannot read past it), then reconciles.
          await reconcileThroughStaleLockReaper({
            runtimeDir: identity.identityPaths.runtime,
            reconcile: () => runtimeFor(identity).reconcile(signal, { skipUnchanged: true, onContention: "wait" }),
            onLoadFailure: (error) => {
              if (options.logger !== undefined) logBindReconcileFailure(options.logger, error)
            },
            ...(options.reflectionHolderSeams === undefined ? {} : { probe: options.reflectionHolderSeams }),
          })
          signal.throwIfAborted()
        } catch (error) {
          signal.throwIfAborted()
          if (options.logger !== undefined) logBindReconcileFailure(options.logger, error)
        }
      })
      .catch((error: unknown) => {
        // A retired session's pass is not a failure: the next bind or turn retries from durable state.
        if (signal.aborted) return
        options.logger?.warn("omo-senpi memory reflection reconciliation failed after a turn", {
          error: describe(error),
        })
      })
      .finally(() => {
        if (sessionReconciles.get(sessionId)?.controller === controller) sessionReconciles.delete(sessionId)
      })
    sessionReconciles.set(sessionId, { controller, done })
    // Off the hook's promise, so the hook tracker no longer sees it; the drain's final work settle still must (#11135).
    void work.track(() => done)
  }
  const retireSessionReconcile = (sessionId: string): Promise<void> | undefined => {
    const flight = sessionReconciles.get(sessionId)
    if (flight === undefined) return undefined
    sessionReconciles.delete(sessionId)
    flight.controller.abort(new DOMException("Memory session retired", "AbortError"))
    return flight.done
  }

  const nudgeWiring = createMemoryNudgeWiring({
    resolveContext,
    resolveSettings: (identity) => {
      const settings = resolveMemorySettings(options.loadConfig({ cwd: options.cwd() }).config.memory)
      const override = settings.agents[identity]?.nudge
      return {
        enabled: override?.enabled ?? settings.nudge.enabled,
        everyUserTurns: override?.every_user_turns ?? settings.nudge.every_user_turns,
      }
    },
  })
  const noticeWiring = createMemoryNoticeWiring({
    resolveContext,
    resolveEditNotice: (identity) => {
      const settings = resolveMemorySettings(options.loadConfig({ cwd: options.cwd() }).config.memory)
      const override = settings.agents[identity]?.soul
      return override?.edit_notice ?? settings.soul.edit_notice
    },
  })

  // Late-bound because the two wirings are mutually dependent by design: recall's drain injects the
  // nudges the Kibitzer composition holds, and the composition wakes its sidecars from recall's
  // collection. The composition is built in registerStatic, before any hook can fire.
  const deliveryRef: { current?: KibitzerComposition["delivery"] } = {}
  // One corpus cache for both: the sidecar's read-only memory tool reads the corpus the candidates came from.
  const corpusCache = (options.createCorpusCache ?? createSharedRecallCorpusCache)(options.logger)

  const projectScope = createProjectMemoryScope({
    resolveContext,
    switches: () => resolveMemorySettings(options.loadConfig({ cwd: options.cwd() }).config.memory).project_scope,
    fallbackCwd: options.cwd,
    env: options.env,
    corpusCache,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })

  const recallWiring = createMemoryRecallWiring({
    resolveContext,
    resolveSettings: () => resolveMemorySettings(options.loadConfig({ cwd: options.cwd() }).config.memory),
    env: options.env,
    corpusCache,
    projectCorpora: projectScope.recallCorpora,
    projectSource: projectScope.sourceFor,
    drainQueued: (sessionId, context) => deliveryRef.current?.drainForPrompt(sessionId, context) ?? [],
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  const kibitzerRef: { current?: KibitzerComposition } = {}
  const maintenance = (options.createMaintenance ?? createMemoryMaintenance)({
    isLiveSession: (sessionId) => options.sessions.has(sessionId),
    memorySettings: () => resolveMemorySettings(options.loadConfig({ cwd: options.cwd() }).config.memory),
    reflectionEnabled: (context) =>
      resolveAgentReflectionSettings(options.loadConfig({ cwd: options.cwd() }).config.memory, context.identity)
        .enabled,
    ownedSidecars: () => new Set([...options.sessions.keys()].map(encodeKibitzerSessionId)),
    // Driver 2 never runs under CI or in a task child; foreign identities use the global layer only.
    hostSweep: () =>
      process.env.CI !== undefined || process.env.OMO_SENPI_TASK_RPC_CHILD === "1"
        ? undefined
        : { settings: resolveMemorySettings(options.loadConfig({ cwd: userHomeDir() }).config.memory) },
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })

  async function flushSkillsUsageTrackers(signal?: AbortSignal): Promise<void> {
    for (const tracker of skillsUsageTrackersRef.current.values()) {
      if (signal?.aborted === true) return
      await tracker.flush(signal)
    }
    for (const tracker of memoryUsageTrackersRef.current.values()) {
      if (signal?.aborted === true) return
      await tracker.flush(signal)
    }
  }

  const shutdownDrain = createShutdownDrain({
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    steps: {
      flushJournal: async (sessionId, signal) => {
        const identity = resolveContext(sessionId)
        if (identity === undefined) return
        await journalWiringFor(identity).journalFor(sessionId).flush(signal)
      },
      enqueueFinalDelta: async (sessionId, signal) => {
        const identity = resolveContext(sessionId)
        if (identity === undefined || signal.aborted) return
        await factsWiringFor(identity).enqueueSettled(sessionId, signal)
      },
      flushSkillsUsage: async (_sessionId, signal) => {
        if (signal.aborted) return
        await flushSkillsUsageTrackers(signal)
      },
    },
  })

  const dreamTriggerWiring = buildDreamTriggerWiring(options, runtimeWiring, activeSession, userActivity.has, work)
  const pressureEstimates = new Map<string, number>()
  const pressureDreamAdmission = createPressureDreamAdmission({
    request: (sessionId) => dreamTriggerWiring.requestPressureDream(sessionId),
    reached: async (sessionId) => {
      const identity = resolveContext(sessionId)
      if (identity === undefined) return false
      const settings = resolveMemorySettings(options.loadConfig({ cwd: options.cwd() }).config.memory)
      return systemPressureReached(identity, settings.compile_warn_tokens, pressureEstimates)
    },
    work,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  shutdownDrain.registerEvaluator(dreamTriggerWiring.shutdownEvaluator())

  function resolvePalacePeople(): PalacePeopleOptions | undefined {
    const people = resolveMemorySettings(options.loadConfig({ cwd: options.cwd() }).config.memory).people
    return {
      enabled: people.enabled,
      limits: { maxEntries: people.max_entries, maxEntryChars: people.max_entry_chars },
    }
  }

  function loadCommandSettings(): MemoryCommandSettings {
    const resolved = options.loadConfig({ cwd: options.cwd() }).config
    return { settings: resolveMemorySettings(resolved.memory), config: resolved }
  }

  return {
    registerStatic(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
      userActivity.register(pi)
      projectScope.register(pi)
      const applyFacts = createConfiguredFactsApplier(options, (sessionId) =>
        resolveContext(sessionId ?? activeSession.current ?? ""),
      )
      reflectionLive.registerRpc(pi, resolveContext, applyFacts)
      publishSessionFactsApplier(applyFacts)
      const kibitzer = createKibitzerComposition({
        env: options.env,
        cwd: options.cwd,
        activeTools: () => activeToolNames(pi),
        permissionPreset: () => pi.getPermissionPreset?.(),
        loadConfig: options.loadConfig,
        resolveContext: (sessionId) => (userActivity.hasInput(sessionId) ? resolveContext(sessionId) : undefined),
        recall: recallWiring,
        corpusCache,
        projectScope,
        ...(ctx.idleCoordinator === undefined ? {} : { coordinator: ctx.idleCoordinator }),
        sendMessage: (message, sendOptions) => pi.sendMessage(message, sendOptions),
        appendEntry: (customType, data) => pi.appendEntry?.(customType, data),
        ...(options.kibitzerChildStarter === undefined ? {} : { childStarter: options.kibitzerChildStarter }),
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      })
      kibitzerRef.current = kibitzer
      deliveryRef.current = kibitzer.delivery
      registerMemoryStatic({
        work,
        pi,
        ctx,
        options,
        promptCache,
        promptPrebuild,
        nudgeWiring,
        noticeWiring,
        recallWiring,
        kibitzer,
        dreamTriggerWiring,
        completionApi: createReflectionCompletionApi,
        resolveContext,
        journalWiringFor,
        factsWiringFor,
        runtimeFor,
        triggerSessionFor: (eventCtx) => {
          const sessionId = sessionIdFrom(eventCtx)
          return sessionId !== undefined && userActivity.has(sessionId)
            ? runtimeWiring.triggerSessionFor(eventCtx)
            : undefined
        },
        resolvePalacePeople,
        loadCommandSettings,
        lastEventCtx,
        activeSession,
        skillsUsageTrackersRef,
        memoryUsageTrackersRef,
        hasUserActivity: userActivity.has,
        onReflectionLaunch: reflectionLive.onReflectionLaunched,
        onJournalSettled: reflectionLive.syncJournal,
        onSettled: async (sessionId, eventCtx, observer) => {
          const identity = resolveContext(sessionId)
          if (identity !== undefined) {
            const reflectionSettle = async (): Promise<void> => {
              observer?.phase("onSettled.reflection.staleHolder")
              await recoverStaleHolderAfterTurn(sessionId, identity, eventCtx, observer?.signal)
            }
            // The pressure check never depends on the stale-holder check's outcome (#15915): one that fails, is
            // aborted or stalls past the settle budget (the observer logs that stall with this phase) still lets the
            // check run. The wait ends at the budget even when the check ignores the abort. The recovery pass is
            // started here but never awaited (#12355).
            try {
              await untilAborted(reflectionSettle(), observer?.signal)
            } finally {
              if (resolveContext(sessionId) === identity && userActivity.has(sessionId)) {
                pressureDreamAdmission.checkAfterSettle(sessionId)
                startSessionReconcile(sessionId, identity)
              }
            }
          }
          observer?.phase("onSettled.status.sync")
          if (resolveContext(sessionId) !== identity) return
          await reflectionLive.onSettled(sessionId, eventCtx, observer?.signal)
          if (identity) reportPublication(identity, eventCtx)
        },
        onMemoryWrite: reflectionLive.syncRpc,
      })
    },

    async afterBind(pi, sessionId, identity, eventCtx): Promise<void> {
      const { repo, locks } = identity.identityPaths
      reportPublication(identity, eventCtx)
      if (publicationPending(repo)) {
        const record = await createLockRecord("finish interrupted memory save")
        await withLock(memoryWriterLockPath(locks), record, async () => {}, { waitTimeoutMs: 5000 }).catch((error) => {
          options.logger?.warn("Memory save is still pending", { error: String(error) })
        })
        reportPublication(identity, eventCtx)
      }
      if (pendingQuestionReceipts.has(repo))
        void work
          .track(async () => {
            const { retryQuestionReceipt } = await import("#omo-memory-commands-runtime")
            await retryQuestionReceipt(identity)
          })
          .catch((error) => options.logger?.warn("Question receipt still pending", { error }))
      // Off the prompt path: a NEW session's first prompt shares this compile of HEAD, or reads what it persisted.
      // A resumed session is pinned to its recorded revision, which may not be HEAD; it gets no prebuild.
      if (branchEntryCount(eventCtx) === 0)
        void promptPrebuild.current?.(identity).catch((error: unknown) => {
          options.logger?.warn("omo-senpi memory block prebuild failed; the first prompt compiles it", {
            error: error instanceof Error ? error.message : String(error),
          })
        })
      activeSession.current = sessionId
      void retireSessionReconcile(sessionId)
      userActivity.reset(sessionId)
      lastEventCtx.current = eventCtx
      reflectionLive.attach(sessionId)
      maintenance.schedule(identity)
      if (branchEntryCount(eventCtx) > 0) {
        await journalWiringFor(identity).reconcileSession(eventCtx)
      }
      factsWiringFor(identity).reconcileExtractor(sessionId)
      await reflectionLive.bind(pi, sessionId, identity, eventCtx, () => {
        pressureDreamAdmission.requestIfAdmitted(sessionId, userActivity.has(sessionId))
      })
    },

    async flushSkillsUsage(): Promise<void> {
      await flushSkillsUsageTrackers()
    },

    onSessionShutdown(input: ShutdownDrainInput & { readonly eventCtx?: unknown }): Promise<void> {
      // Cancel the detached recovery pass first; the drain's reconcile settle lets an admitted transition finish.
      const reconciling = retireSessionReconcile(input.sessionId)
      if (reflectionLive.retire(input.sessionId) && input.eventCtx !== undefined) {
        lastEventCtx.current = input.eventCtx
      }
      const resetSession = (sessionId: string): void => {
        userActivity.reset(sessionId)
        const identity = resolveContext(sessionId)
        if (identity !== undefined) journalWiringFor(identity).release(sessionId)
      }
      const parts = {
        shutdownDrain,
        maintenance,
        reflectionLive,
        corpusCache,
        promptCache,
        kibitzerRef,
        resolveContext,
        factsWiringFor,
      }
      return runMemorySessionShutdown(
        {
          ...parts,
          sessions: options.sessions,
          launches: runtimeWiring,
          work,
          resetSession,
          reconciling,
        },
        input,
      )
    },

    registerShutdownEvaluator(evaluator: ShutdownEvaluator): void {
      shutdownDrain.registerEvaluator(evaluator)
    },

    clearStatus: reflectionLive.clearStatus,
    onSyncStatusChanged: reflectionLive.onSyncStatusChanged,

    async whenIdle(): Promise<void> {
      await kibitzerRef.current?.whenIdle()
    },
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Settles with `work`, or rejects with the signal's reason once it aborts, whichever comes first. */
function untilAborted(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return work
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
    if (signal.aborted) onAbort()
  })
}
