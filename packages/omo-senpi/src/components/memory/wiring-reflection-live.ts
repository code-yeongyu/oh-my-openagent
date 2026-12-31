import { join } from "node:path"

import type { ReservedRun, TranscriptProjection } from "@oh-my-opencode/memory-core"

import { createOncePerSessionGuard } from "../task/usage-guidance"
import type { SenpiExtensionAPI } from "../../extension/types"
import { hasMemoryCapabilities } from "./capabilities"
import type { MemoryIdentityContext } from "./context"
import { resolveMemorySettings } from "./identity-runtime"
import type { MemoryFactsApplier } from "./facts-apply-rpc"
import { createMemoryRpcBridge, type MemoryRpcBridge } from "./memory-rpc-bridge"
import { resolveAgentReflectionSettings } from "./reflection-settings"
import { isStaleExtensionContextError } from "./stale-extension-context"
import { MEMORY_STATUS_KEY, refreshMemoryStatus } from "./status"
import { createActiveReflectionRuns } from "./status-active-runs"
import { createMemoryFooterStatusLive } from "./status-live-wiring"
import { createSyncStatusNotifier, deliverSyncStatusChange } from "./sync-status-surface"
import {
  consumePendingReflectionCompletions,
  emitReflectionHealthAlert,
  emitReflectionParkAlert,
  type ReflectionCompletionApi,
  type ReflectionLiveSession,
} from "./worker"
import { describeReflectionLauncher } from "./worker/launcher-identity"
import { createRetainedSession } from "./worker/retained-session"
import { guardedStatus, readUi, sessionIdFrom } from "./wiring-context"
import type { MemoryWiringOptions, StatusUi } from "./wiring-types"

export interface MemoryReflectionLiveWiring {
  currentSession(): ReflectionLiveSession | undefined
  registerRpc(
    pi: SenpiExtensionAPI,
    resolveContext: (sessionId: string) => MemoryIdentityContext | undefined,
    applyFacts?: MemoryFactsApplier,
  ): void
  attach(sessionId: string): void
  retire(sessionId: string): boolean
  bind(
    pi: SenpiExtensionAPI,
    sessionId: string,
    identity: MemoryIdentityContext,
    eventCtx: unknown,
    requestPressureDream: () => void,
  ): Promise<void>
  onReflectionLaunched(identity: string, run: ReservedRun): Promise<void>
  onLiveReflectionCompleted(identity: string, runId: string): Promise<void>
  onSettled(sessionId: string, eventCtx: unknown, signal?: AbortSignal): Promise<void>
  syncRpc(): Promise<void>
  syncJournal(sessionId: string, entries: readonly TranscriptProjection[]): Promise<void>
  shutdown(identity?: string): void
  /** Resolves once every status refresh started by bind or settle has finished (each one runs git in the identity dir). */
  settled(): Promise<void>
  clearStatus(eventCtx: unknown): void
  onSyncStatusChanged(repo: string): Promise<void>
}

// A pi captured at bind is retired by session replacement or runtime reload. Under --multi-session
// the RPC host replaces sessions inside one long-lived process, so a reflection run launched off a
// reservation right at boot can probe a ctx retired before the first fresh bind (#7946).
export function createReflectionCompletionApi(pi: SenpiExtensionAPI): ReflectionCompletionApi | undefined {
  if (!hasMemoryCapabilities(pi)) return undefined
  return {
    // Best-effort journal writes: a stale pi means the session this entry would journal into is
    // gone, so swallow the guard's throw instead of letting it kill the reflection run upstream.
    appendEntry: (customType, data) => {
      try {
        pi.appendEntry(customType, data)
      } catch (error) {
        if (!isStaleExtensionContextError(error)) throw error
      }
    },
    registerEntryRenderer: (customType, renderer) => {
      try {
        pi.registerEntryRenderer(customType, renderer)
      } catch (error) {
        if (!isStaleExtensionContextError(error)) throw error
      }
    },
  }
}

export function createMemoryReflectionLiveWiring(
  options: MemoryWiringOptions,
  activeSession: { current?: string },
  lastEventCtx: { current?: unknown },
): MemoryReflectionLiveWiring {
  const activeRuns = createActiveReflectionRuns()
  const healthAlertOnce = createOncePerSessionGuard()
  const liveSession: { current?: ReflectionLiveSession } = {}
  // Print mode can rebind the same id before the previous bind's shutdown arrives.
  const outstandingBinds = new Map<string, number>()
  const rpcBridge: { current?: MemoryRpcBridge } = {}
  const statusRefreshes = new Set<Promise<unknown>>()
  const track = (refresh: Promise<unknown>): void => {
    const tracked: Promise<unknown> = refresh.catch(() => {}).finally(() => statusRefreshes.delete(tracked))
    statusRefreshes.add(tracked)
  }
  function releaseNotices() {
    const session = liveSession.current?.retainedSession
    if (session)
      track(
        session
          .close()
          .catch((error) => options.logger?.warn("memory notice release failed", { error: describe(error) })),
      )
  }
  const footerLive = createMemoryFooterStatusLive({
    resolveContext: (sessionId) => options.sessions.get(sessionId)?.context,
    isActive: (identity) => activeRuns.isActive(identity),
    ...(options.footerTimers === undefined ? {} : { timers: options.footerTimers }),
    ...(options.syncStatus === undefined ? {} : { syncStatus: options.syncStatus }),
  })
  const syncNotifier = options.syncStatus === undefined ? undefined : createSyncStatusNotifier(options.syncStatus)

  async function onReflectionLaunched(identity: string, run: ReservedRun): Promise<void> {
    activeRuns.start(identity, run.runId, launchDetails(options, identity, run))
    footerLive.syncActive(activeSession.current, readUi(lastEventCtx.current))
    await rpcBridge.current?.sync()
  }

  async function onLiveReflectionCompleted(identity: string, runId: string): Promise<void> {
    activeRuns.settle(identity, runId)
    const ui = readUi(lastEventCtx.current)
    footerLive.syncActive(activeSession.current, ui)
    await footerLive.refresh(activeSession.current, ui)
    // syncActive started the footer restore that replaces the spinner; a refresh that finds the fingerprint already
    // recorded returns early, so the completion is delivered only once that restore has landed too.
    await footerLive.settled()
    await rpcBridge.current?.sync()
  }

  return {
    currentSession: () => liveSession.current,
    registerRpc(pi, resolveContext, applyFacts): void {
      rpcBridge.current = createMemoryRpcBridge(pi, {
        resolveContext,
        activeRun: (identity) => activeRuns.current(identity),
        ...(applyFacts === undefined ? {} : { applyFacts }),
        ...(options.syncStatus === undefined ? {} : { syncStatus: options.syncStatus }),
      })
    },
    attach(sessionId): void {
      outstandingBinds.set(sessionId, (outstandingBinds.get(sessionId) ?? 0) + 1)
      rpcBridge.current?.attach(sessionId)
    },
    retire(sessionId): boolean {
      const count = outstandingBinds.get(sessionId) ?? 0
      if (count > 1) {
        outstandingBinds.set(sessionId, count - 1)
        return false
      }
      outstandingBinds.delete(sessionId)
      if (activeSession.current !== sessionId) return false
      releaseNotices()
      liveSession.current = undefined
      return true
    },
    async bind(pi, sessionId, identity, eventCtx, requestPressureDream): Promise<void> {
      const ui = readUi(eventCtx)
      // The engine emits transitions only; a failure may have started before this session became active.
      await syncNotifier?.changed(identity.identityPaths.repo, ui)
      releaseNotices()
      const api = createReflectionCompletionApi(pi)
      liveSession.current =
        api === undefined
          ? undefined
          : {
              sessionId,
              api,
              identityContext: identity,
              trackNoticeScan: track,
              retainedSession: identity.oneShot
                ? undefined
                : createRetainedSession(
                    eventCtx,
                    () => liveSession.current?.api === api && sessionIdFrom(eventCtx) === sessionId,
                  ),
              ...(ui === undefined ? {} : { ui }),
              ...(options.logger === undefined ? {} : { logger: options.logger }),
            }
      const initialStatus = refreshInitialStatus(options, sessionId, identity, ui, requestPressureDream)
      if (initialStatus !== undefined) track(initialStatus)
      if (liveSession.current !== undefined) {
        try {
          await drainCompletions(
            identity,
            liveSession.current,
            activeRuns.settle,
            healthAlertOnce,
            describeReflectionLauncher({
              env: options.env,
              execPath: process.execPath,
              pid: process.pid,
              sessionId,
            }),
            (options.now ?? Date.now)(),
          )
          footerLive.syncActive(sessionId, ui)
          await footerLive.refresh(sessionId, ui)
        } catch (error) {
          options.logger?.warn("memory reflection completion drain failed", { error: describe(error) })
        }
      }
      await rpcBridge.current?.sync()
    },
    onReflectionLaunched,
    onLiveReflectionCompleted,
    async onSettled(sessionId, eventCtx, signal): Promise<void> {
      signal?.throwIfAborted()
      const ui = readUi(eventCtx)
      const identity = options.sessions.get(sessionId)?.context
      track(
        footerLive.refresh(
          sessionId,
          ui === undefined
            ? undefined
            : guardedStatus(ui, () => !signal?.aborted && options.sessions.get(sessionId)?.context === identity),
        ),
      )
      const live = liveSession.current
      if (identity && live?.sessionId === sessionId && live.retainedSession?.pending) {
        live.retainedSession.retry()
        await consumePendingReflectionCompletions(
          join(identity.identityPaths.reflection, "completions"),
          identity.identity,
          live,
        )
      }
      await rpcBridge.current?.sync(signal)
    },
    async syncRpc(): Promise<void> {
      await rpcBridge.current?.sync()
    },
    async syncJournal(sessionId, entries): Promise<void> {
      if (activeSession.current === sessionId) await rpcBridge.current?.syncJournal(entries)
    },
    shutdown(identity): void {
      if (liveSession.current !== undefined) return
      if (identity !== undefined) activeRuns.clear(identity)
      footerLive.dispose()
      rpcBridge.current?.detach()
    },
    async settled(): Promise<void> {
      while (statusRefreshes.size > 0) await Promise.all([...statusRefreshes])
      await footerLive.settled()
    },
    clearStatus(eventCtx): void {
      footerLive.stop()
      readUi(eventCtx)?.setStatus(MEMORY_STATUS_KEY, undefined)
    },
    async onSyncStatusChanged(repo): Promise<void> {
      const sessionId = activeSession.current
      const context = sessionId === undefined ? undefined : options.sessions.get(sessionId)?.context
      const ui = readUi(lastEventCtx.current)
      await deliverSyncStatusChange({
        repo,
        isActiveRepo: sessionId !== undefined && context?.identityPaths.repo === repo,
        notifier: syncNotifier,
        ui,
        refreshFooter: () => {
          if (sessionId !== undefined) track(footerLive.refresh(sessionId, ui))
        },
        pushRpc: async () => {
          await rpcBridge.current?.sync()
        },
      })
    },
  }
}

function launchDetails(options: MemoryWiringOptions, identity: string, run: ReservedRun) {
  const settings = resolveMemorySettings(options.loadConfig({ cwd: options.cwd() }).config.memory)
  return {
    trigger: run.request.trigger,
    category: resolveAgentReflectionSettings(settings, identity).category,
    startedAt: run.reservedAt ?? new Date((options.now ?? Date.now)()).toISOString(),
  }
}

function refreshInitialStatus(
  options: MemoryWiringOptions,
  sessionId: string,
  identity: MemoryIdentityContext,
  ui: StatusUi | undefined,
  requestPressureDream: () => void,
): Promise<unknown> | undefined {
  if (ui === undefined) return undefined
  const settings = resolveMemorySettings(options.loadConfig({ cwd: options.cwd() }).config.memory)
  return refreshMemoryStatus({
    context: identity,
    ui,
    compileWarnTokens: settings.compile_warn_tokens,
    alreadyNotified: false,
    requestPressureDream,
    sessionId,
    ...(options.syncStatus === undefined ? {} : { syncStatus: options.syncStatus }),
  })
}

async function drainCompletions(
  identity: MemoryIdentityContext,
  liveSession: ReflectionLiveSession,
  settle: (identity: string, runId: string) => void,
  healthAlertOnce: (key: string) => boolean,
  currentLauncher: ReturnType<typeof describeReflectionLauncher>,
  now: number,
): Promise<void> {
  const completionsDir = join(identity.identityPaths.reflection, "completions")
  const consumed = await consumePendingReflectionCompletions(completionsDir, identity.identity, liveSession, now)
  for (const record of consumed) settle(identity.identity, record.runId)
  await emitReflectionHealthAlert(completionsDir, identity.identity, liveSession, healthAlertOnce, {
    observedRunIds: consumed.map((record) => record.runId),
    currentLauncher,
    now,
  })
  await emitReflectionParkAlert(identity.identityPaths.reflection, identity.identity, liveSession, healthAlertOnce)
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
