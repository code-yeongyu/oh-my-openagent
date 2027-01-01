import { AGREEMENT_FLAGGED_ENTRY_TYPE } from "./agreement-notice"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { join } from "node:path"

import {
  resolveMemoryRoot,
  type MemoryBlockCache,
  type InFlightReads,
  type ReservedRun,
  type TranscriptProjection,
} from "@oh-my-opencode/memory-core"

import type { ComponentContext, SenpiExtensionAPI, SettleObserver } from "../../extension/types"
import { hasMemoryCapabilities } from "./capabilities"
import { registerMemoryCommands } from "./commands/register"
import { loadMemoryCommandsRuntime } from "./commands/runtime-loader"
import type { MemoryCommandIdentity, MemoryCommandSettings } from "./commands/types"
import type { DreamTriggerWiring } from "./dream-trigger"
import { resolveFactsAgreements } from "./facts-agreements"
import type { MemoryFactsWiring } from "./facts-wiring"
import { registerMemoryGuard } from "./guard"
import { registerMemoryFilesystemPolicy } from "./policy-guard"
import type { MemoryIdentityRuntime } from "./identity-runtime"
import type { MemoryJournalWiring } from "./journal-wiring"
import { registerJournalSettleDelivery } from "./journal-settle-delivery"
import type { createMemoryNudgeWiring } from "./nudge-wiring"
import { registerPalaceCommand } from "./palace/command"
import { registerMemorySkillsScope } from "./skills-scope"
import { registerSkillsUsage, type SkillsUsageTracker } from "./skills-usage"
import { registerMemoryUsage, type MemoryUsageTracker } from "./memory-usage"
import type { createMemoryNoticeWiring } from "./memory-notice-wiring"
import type { KibitzerComposition } from "./kibitzer"
import type { createMemoryRecallWiring } from "./recall-wiring"
import { recoverStaleReflectionHolder } from "./reflection-stale-active"
import { createReflectionTriggerWiring } from "./trigger-wiring"
import { registerMemoryToolSurface } from "./tools"
import {
  registerReflectionCompletionRenderer,
  registerReflectionHealthRenderer,
  registerReflectionParkedRenderer,
  type ReflectionCompletionApi,
} from "./worker"
import { checkMemoryLoss } from "./size-loss-notice"
import { branchEntryCount, isRecord, readUi, sessionIdFrom } from "./wiring-context"
import { registerMemoryWriteListener } from "./wiring-memory-write"
import type { MemoryWiringOptions } from "./wiring-types"
import type { MemoryIdentityContext } from "./context"
import { createMemoryPromptHandler as createPromptHandler } from "./prompt"
import { createMemoryNoticeInputs } from "./wiring-notice-inputs"
import { createProjectionPins, PROJECTION_PIN_ENTRY_TYPE } from "./projection-pin"
import { isOneShotSurface } from "./transient-identity"
import { registerQuestionTurns } from "./question-turns"
import { projectionLimits } from "./projection-limits"
import { resolveMemoryModelRegistry } from "./model-registry-resolver"
import { resolveMemorySessionModel } from "./session-model-resolver"

export function registerMemoryStatic(input: {
  readonly pi: SenpiExtensionAPI
  readonly ctx: ComponentContext
  readonly options: MemoryWiringOptions
  readonly work: InFlightReads
  readonly promptCache: MemoryBlockCache
  /** Set to the prompt handler's prebuild once registered; session bind calls it. */
  readonly promptPrebuild: { current?: (context: MemoryIdentityContext) => Promise<void> }
  readonly nudgeWiring: ReturnType<typeof createMemoryNudgeWiring>
  readonly noticeWiring: ReturnType<typeof createMemoryNoticeWiring>
  readonly recallWiring: ReturnType<typeof createMemoryRecallWiring>
  readonly kibitzer: KibitzerComposition
  readonly dreamTriggerWiring: DreamTriggerWiring
  readonly completionApi: (pi: SenpiExtensionAPI) => ReflectionCompletionApi | undefined
  readonly resolveContext: (sessionId: string) => MemoryIdentityContext | undefined
  readonly journalWiringFor: (identity: MemoryIdentityContext) => MemoryJournalWiring
  readonly factsWiringFor: (identity: MemoryIdentityContext) => MemoryFactsWiring
  readonly runtimeFor: (identity: MemoryIdentityContext) => MemoryIdentityRuntime
  readonly triggerSessionFor: Parameters<typeof createReflectionTriggerWiring>[0]["resolveSession"]
  readonly resolvePalacePeople: Parameters<typeof registerPalaceCommand>[2]
  readonly loadCommandSettings: () => MemoryCommandSettings
  readonly lastEventCtx: { current?: unknown }
  readonly activeSession: { current?: string }
  readonly skillsUsageTrackersRef: { current: Map<string, SkillsUsageTracker> }
  readonly memoryUsageTrackersRef: { current: Map<string, MemoryUsageTracker> }
  readonly hasUserActivity: (sessionId: string) => boolean
  /** Fires at the manual reflection launch site so the footer animates while the run is in flight. */
  readonly onReflectionLaunch?: (identity: string, run: ReservedRun) => void | Promise<void>
  /** Fires after each settle so the footer can refresh its segments behind the fingerprint gate. */
  readonly onSettled?: (sessionId: string, eventCtx: unknown, observer?: SettleObserver) => void | Promise<void>
  /** Required journal snapshot delivery, before optional facts/reflection observation. */
  readonly onJournalSettled?: (sessionId: string, entries: readonly TranscriptProjection[]) => void | Promise<void>
  /** Fires after every successful memory write, independent of the once-only footer latch. */
  readonly onMemoryWrite?: (sessionId: string) => void | Promise<void>
}): void {
  const {
    pi,
    ctx,
    options,
    promptCache,
    promptPrebuild,
    nudgeWiring,
    noticeWiring,
    recallWiring,
    dreamTriggerWiring,
    completionApi,
    resolveContext,
    journalWiringFor,
    factsWiringFor,
    runtimeFor,
    triggerSessionFor,
    resolvePalacePeople,
    loadCommandSettings,
    lastEventCtx,
    activeSession,
    skillsUsageTrackersRef,
    memoryUsageTrackersRef,
    onReflectionLaunch,
    onSettled,
    onJournalSettled,
    onMemoryWrite,
  } = input
  const api = completionApi(pi)
  if (api !== undefined) {
    registerReflectionCompletionRenderer(api)
    registerReflectionHealthRenderer(api)
    registerReflectionParkedRenderer(api)
  }
  if (hasMemoryCapabilities(pi)) {
    nudgeWiring.register(pi)
    noticeWiring.register(pi)
  }
  const projectionPins = createProjectionPins(
    options.deviceName === undefined ? {} : { deviceName: options.deviceName },
  )
  const entryApi = hasMemoryCapabilities(pi) ? pi : undefined
  // A host may reopen a parked session without a client, even in a UI-capable mode.
  const unattended = new Set<string>()
  const noticeInputs = createMemoryNoticeInputs({
    canDeliverAgreements: (id) => entryApi !== undefined && (!unattended.has(id) || input.hasUserActivity(id)),
    resolveContext,
    loadSettings: () => loadCommandSettings().settings,
    ...(entryApi === undefined ? {} : { appendEntry: (customType, data) => entryApi.appendEntry(customType, data) }),
    onWarn: (message, detail) => options.logger?.warn(message, detail),
  })
  const wishTurns = registerQuestionTurns(pi, options.env)
  type Window = {
    interrupted?: boolean
    dir: string
    person?: { sender?: { id: string } }
    questions?: () => Promise<void>
  }
  const attending = new Map<string, Window>()
  pi.on("input", (_, eventCtx) => {
    const owner = attending.get(sessionIdFrom(eventCtx) ?? "")
    if (owner) owner.interrupted = true
  })
  const promptHandler = createPromptHandler({
    resolveContext,
    cache: promptCache,
    pins: projectionPins,
    ...(entryApi === undefined
      ? {}
      : { recordPin: (record) => entryApi.appendEntry(PROJECTION_PIN_ENTRY_TYPE, record) }),
    onRepin: (sessionId, reason) => options.logger?.info("omo-senpi memory projection repinned", { sessionId, reason }),
    resolveCompileWarnTokens: () => loadCommandSettings().settings.compile_warn_tokens,
    resolveAgreementThreshold: (identity) => {
      const settings = loadCommandSettings().settings
      return settings.agents[identity]?.agreements?.needs_human_threshold ?? settings.agreements.needs_human_threshold
    },
    resolveProjectionLimits: (identity) => projectionLimits(loadCommandSettings().settings, identity),
    resolveNudgeTurns: (repo, sessionId, identity) => nudgeWiring.nudgeTurns(repo, sessionId, identity),
    onNoticeInputFailed: (notice, sessionId, error) => {
      options.logger?.warn("omo-senpi memory notice input failed; this turn has no such notice", {
        notice,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    },
    ...noticeInputs,
  })
  promptPrebuild.current = (context) => promptHandler.prebuild(context)
  pi.on(
    "before_agent_start",
    async (payload, eventCtx) => {
      if (!isPreview(payload)) {
        lastEventCtx.current = eventCtx
        const id = sessionIdFrom(eventCtx)
        const context = id && (!unattended.has(id) || input.hasUserActivity(id)) && resolveContext(id)
        if (id) {
          const prior = attending.get(id)
          if (prior) attending.set(id, { dir: prior.dir })
        }
        const turn = id && wishTurns(payload, eventCtx, id)
        if (
          id &&
          turn &&
          context &&
          !context.oneShot &&
          !unattended.has(id) &&
          context.binding.identity === context.identity &&
          entryApi &&
          resolveFactsAgreements({ memory: loadCommandSettings().settings }, context.identity).enabled &&
          isRecord(eventCtx)
        ) {
          const dir = context.identityPaths.notices
          const ui = readUi(eventCtx)
          const owner: Window = { dir, person: { sender: turn.sender } }
          attending.set(id, owner)
          const { factsRun, reserveQuestions } = await import("#omo-memory-commands-runtime")
          const surface = {
            window: attending,
            sender: turn.sender?.id,
            show(line: string) {
              if (
                attending.get(id) !== owner ||
                unattended.has(id) ||
                resolveContext(id)?.identityPaths.notices !== dir ||
                (activeSession.current && activeSession.current !== id)
              )
                return false
              if (eventCtx.mode === "rpc") {
                if (!ui) return false
                ui.notify(line, "warning")
              } else entryApi.appendEntry(AGREEMENT_FLAGGED_ENTRY_TYPE, { wish: line })
              return true
            },
          }
          owner.questions = async () => {
            const memory = loadCommandSettings().settings
            const { enabled, policy } = resolveFactsAgreements({ memory }, context.identity)
            if (!enabled || !(memory.agents[context.identity]?.facts?.enabled ?? memory.facts.enabled)) return
            await reserveQuestions(
              context,
              policy.needsHumanThreshold,
              turn,
              (line) => {
                const editor = eventCtx.ui
                if (
                  owner.interrupted ||
                  (typeof eventCtx.isIdle === "function" && !eventCtx.isIdle()) ||
                  (typeof eventCtx.hasPendingMessages === "function" && eventCtx.hasPendingMessages()) ||
                  (isRecord(editor) && typeof editor.getEditorText === "function" && editor.getEditorText())
                )
                  return false
                return surface.show(line)
              },
              options.now ?? Date.now,
            )
          }
          await factsRun
            .attendWishes(dir, id, surface)
            .catch((error) => ctx.logger.warn("Agreement notice unavailable", { error }))
        }
        const ui = isRecord(eventCtx) && eventCtx.hasUI === true && readUi(eventCtx)
        if (ui && context && !context.oneShot)
          await checkMemoryLoss(context, (message) => ui.notify(message, "warning")).catch((error) =>
            ctx.logger.warn("Memory size check failed", { error }),
          )
      }
      return promptHandler(payload, eventCtx)
    },
    { previewSafe: true },
  )
  pi.on("agent_end", (payload, eventCtx) => {
    const owner = attending.get(sessionIdFrom(eventCtx) ?? "")
    if (!owner?.questions || !isRecord(payload) || payload.willRetry) return
    const ask = owner.questions
    delete owner.questions
    const last = Array.isArray(payload.messages) ? payload.messages.at(-1) : undefined
    if (
      payload.aborted ||
      !isRecord(last) ||
      last.role !== "assistant" ||
      last.stopReason !== "stop" ||
      !Array.isArray(last.content) ||
      !last.content.some(
        (part: unknown) =>
          isRecord(part) &&
          part.type === "text" &&
          typeof part.text === "string" &&
          /[^\s\p{Default_Ignorable_Code_Point}\p{Cc}]/u.test(part.text),
      )
    )
      return
    void input.work.track(ask).catch((error) => {
      if (!(error instanceof Error && error.name === "LockContentionError"))
        ctx.logger.warn("Agreement questions unavailable", { error })
    })
  })
  // Recall owns a SEPARATE before_agent_start handler registered AFTER the projection handler:
  // senpi merges one message per handler in registration order, so the hint lands last and the
  // prompt handler stays the only writer of systemPrompt.
  if (hasMemoryCapabilities(pi)) recallWiring.register(pi)
  // Kibitzer hooks come LAST: their before_agent_start handler only captures the prompt for the
  // resident sidecar and never contributes a message, so registering it after the projection
  // handler keeps handler results ordered projection-first, the same invariant the recall
  // registration above documents. Its agent_settled handler is bookkeeping, never a wake.
  if (hasMemoryCapabilities(pi)) input.kibitzer.registerHooks(pi)
  pi.on("session_start", (payload, eventCtx) => {
    if (eventCtx !== undefined) lastEventCtx.current = eventCtx
    const id = sessionIdFrom(eventCtx)
    if (id === undefined) return
    if (isRecord(payload) && payload.attended === false) unattended.add(id)
    else unattended.delete(id)
  })
  pi.on("session_shutdown", async (_payload, eventCtx) => {
    const id = sessionIdFrom(eventCtx)
    if (id !== undefined) {
      unattended.delete(id)
      const owner = attending.get(id)
      attending.delete(id)
      if (owner) await (await import("#omo-memory-commands-runtime")).factsRun.leaveWishes(owner.dir, id, attending)
    }
  })
  registerJournalSettleDelivery(pi, {
    resolveContext,
    lastEventCtx,
    activeSession,
    ...(onJournalSettled === undefined ? {} : { deliver: onJournalSettled }),
  })
  pi.on(
    "agent_settled",
    async (_payload, eventCtx, observer) => {
      lastEventCtx.current = eventCtx
      const sessionId = sessionIdFrom(eventCtx)
      if (sessionId === undefined) return undefined
      const identity = resolveContext(sessionId)
      if (identity === undefined) return undefined
      activeSession.current = sessionId
      if (branchEntryCount(eventCtx) === 0) {
        await onSettled?.(sessionId, eventCtx, observer)
        return undefined
      }
      // Read host getters while this event context is live, before journal or queue I/O.
      const selection =
        !identity.oneShot && input.hasUserActivity(sessionId)
          ? {
              registry: resolveMemoryModelRegistry(eventCtx),
              sessionModel: resolveMemorySessionModel(eventCtx),
            }
          : undefined
      observer?.phase("onSettled.journal.reconcileSession")
      const result = await journalWiringFor(identity).reconcileSession(eventCtx, observer?.signal)
      observer?.signal.throwIfAborted()
      if (resolveContext(sessionId) !== identity) return result
      if (input.hasUserActivity(sessionId)) {
        observer?.phase("onSettled.facts.enqueue")
        const facts = factsWiringFor(identity)
        // A one-shot shutdown would cancel the extractor. Keep its journal delta for a later run.
        if (identity.oneShot) await facts.enqueueSettled(sessionId, observer?.signal)
        else await facts.onSettled(sessionId, selection, observer?.signal)
      }
      observer?.signal.throwIfAborted()
      if (resolveContext(sessionId) !== identity) return result
      await onSettled?.(sessionId, eventCtx, observer)
      return result
    },
    { hookLabel: "onSettled" },
  )
  registerMemoryWriteListener(pi, options, onMemoryWrite)
  const bustPromptCache = () => {
    promptCache.clear()
    projectionPins.requestRefresh()
  }
  registerMemoryToolSurface(pi, (id = activeSession.current) => (id === undefined ? undefined : resolveContext(id)), {
    onCommit: (commit) => {
      const context = activeSession.current === undefined ? undefined : resolveContext(activeSession.current)
      if (context !== undefined) noticeWiring.onCommit(context, commit)
    },
    // Read per call rather than latched at registration: the gate is presentation-only, so a
    // config edit takes effect on the next write instead of at the next restart.
    writeNotice: {
      get enabled(): boolean {
        return resolveWriteNoticeEnabled(loadCommandSettings, activeSession, resolveContext)
      },
      resolveSessionId: () => activeSession.current,
    },
  })
  const policy = registerMemoryFilesystemPolicy(
    pi,
    () => (activeSession.current === undefined ? undefined : resolveContext(activeSession.current)),
    resolveMemoryRoot(options.env, options.cwd()),
  )
  registerMemoryGuard(pi, ctx, {
    hostPrunesWalks: policy.status === "registered" && policy.entryPruning,
    getContext: (eventContext) => {
      const sessionId = sessionIdFrom(eventContext)
      return sessionId === undefined ? undefined : resolveContext(sessionId)
    },
    resolveCwd: options.cwd,
  })
  registerMemorySkillsScope(pi, { resolveContext })
  const skillsUsageTrackers = registerSkillsUsage(pi, {
    resolveContext: (eventContext) => {
      const sessionId = sessionIdFrom(eventContext)
      return sessionId === undefined ? undefined : resolveContext(sessionId)
    },
    resolveCwd: options.cwd,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  skillsUsageTrackersRef.current = skillsUsageTrackers
  const memoryUsageTrackers = registerMemoryUsage(pi, {
    resolveContext: (eventContext) => {
      const sessionId = sessionIdFrom(eventContext)
      return sessionId === undefined ? undefined : resolveContext(sessionId)
    },
    resolveCwd: options.cwd,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  memoryUsageTrackersRef.current = memoryUsageTrackers
  registerPalaceCommand(
    pi,
    () => (activeSession.current === undefined ? undefined : resolveContext(activeSession.current)),
    resolvePalacePeople,
  )
  registerMemoryCommands(pi, {
    logger: ctx.logger,
    now: options.now,
    canAnswerQuestions(id, sender, mode) {
      const context = resolveContext(id)
      const window = attending.get(id)
      return (
        !!context &&
        !context.oneShot &&
        context.binding.identity === context.identity &&
        !unattended.has(id) &&
        !isOneShotSurface({ pi, env: options.env }) &&
        (window ? !!window.person && window.person.sender?.id === sender : mode !== "rpc")
      )
    },
    contextForSession: (sessionId) => asCommandIdentity(resolveContext(sessionId)),
    resolveIdentity: () =>
      activeSession.current === undefined ? undefined : asCommandIdentity(resolveContext(activeSession.current)),
    loadSettings: loadCommandSettings,
    bustPromptCache,
    reflectionLockFix: async (sessionId, { dryRun }) => {
      const identity = resolveContext(sessionId)
      if (identity === undefined) return []
      const runtime = runtimeFor(identity)
      const { formatStaleLockFixLines, reclaimDeadOwnerLocks, runStaleLockReaper } = await loadMemoryCommandsRuntime()
      const report = await runStaleLockReaper({
        runtimeDir: identity.identityPaths.runtime,
        // Interactive: like the per-turn pass, never wait on another run's deadline here.
        settle: () => runtime.reconcile(undefined, { waitPolicy: "none" }),
        dryRun,
        ...(options.reflectionHolderSeams === undefined ? {} : { probe: options.reflectionHolderSeams }),
      })
      const locks = dryRun ? undefined : await reclaimDeadOwnerLocks(identity.identityPaths.locks)
      return formatStaleLockFixLines(identity.identity, report, locks)
    },
    reflectionSink: {
      request: async (request) => {
        if (activeSession.current === undefined) throw new Error("no bound memory session")
        const identity = resolveContext(activeSession.current)
        if (identity === undefined) throw new Error("no bound memory session")
        const runtime = runtimeFor(identity)
        const result = await runtime.store.evaluate(activeSession.current, {
          kind: "manual",
          ...(request.focus === undefined ? {} : { focus: request.focus }),
          ...(request.recentN === undefined ? {} : { recentN: request.recentN }),
          ...(request.conversationIds === undefined ? {} : { conversationIds: request.conversationIds }),
        })
        if (result === null) throw new Error("reflection reservation rejected")
        if (result.status === "parked") throw new Error("manual reflection must bypass the park gate")
        if (result.status === "active") {
          void runtime.launch(result.run)
          await onReflectionLaunch?.(identity.identity, result.run)
          return { disposition: "reserved", runId: result.run.runId }
        }
        // The lock may be held by a run whose host died after this session reconciled (#10377).
        const recovery = await recoverStaleReflectionHolder({
          reflectionDir: identity.identityPaths.reflection,
          reconcile: () => runtime.reconcile(),
          ...(options.reflectionHolderSeams === undefined ? {} : { seams: options.reflectionHolderSeams }),
        })
        return {
          disposition: "pending",
          runId: result.run.runId,
          ...(recovery.recoveredRunId === undefined ? {} : { recoveredRunId: recovery.recoveredRunId }),
          ...(recovery.notice === undefined ? {} : { stuck: recovery.notice }),
        }
      },
    },
    dreamSink: { request: (request) => dreamTriggerWiring.requestManualDream(request) },
    factsSink: {
      learner: () => {
        const identity = activeSession.current === undefined ? undefined : resolveContext(activeSession.current)
        return identity && factsWiringFor(identity).learner?.()
      },
      // An explicit unpark is a user action, not boot reconciliation.
      reconcile: async () => {
        const identity = activeSession.current === undefined ? undefined : resolveContext(activeSession.current)
        if (identity !== undefined) factsWiringFor(identity).launchExtractor()
      },
    },
    sessionsDir: () => join(options.env.SENPI_CODING_AGENT_DIR ?? join(userHomeDir(), ".senpi", "agent"), "sessions"),
  })
  const triggerWiring = createReflectionTriggerWiring({
    resolveSession: triggerSessionFor,
    onLaunch: () => {},
    // A compaction rewrites the transcript the pending nudges were judged against, so they die with it.
    onCompactionAccepted: (conversationId) =>
      input.kibitzer.onCompactionAccepted(conversationId, resolveContext(conversationId)),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  triggerWiring.register(pi)
  dreamTriggerWiring.register(pi)
}

function isPreview(value: unknown): boolean {
  return typeof value === "object" && value !== null && "preview" in value && value.preview === true
}

/** memory.write_notice.enabled for the bound identity, honouring its per-agent override. */
function resolveWriteNoticeEnabled(
  loadCommandSettings: () => MemoryCommandSettings,
  activeSession: { current?: string },
  resolveContext: (sessionId: string) => MemoryIdentityContext | undefined,
): boolean {
  try {
    const settings = loadCommandSettings().settings
    const identity = activeSession.current === undefined ? undefined : resolveContext(activeSession.current)?.identity
    const override = identity === undefined ? undefined : settings.agents[identity]?.write_notice
    return override?.enabled ?? settings.write_notice.enabled
  } catch {
    // Presentation must never depend on config health: an unreadable config keeps the default on.
    return true
  }
}

function asCommandIdentity(identity: MemoryIdentityContext | undefined): MemoryCommandIdentity | undefined {
  if (identity === undefined) return undefined
  return { identity: identity.identity, identityPaths: identity.identityPaths }
}
