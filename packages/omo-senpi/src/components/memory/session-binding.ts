// Session binding for the memory component: the host's session surface, the per-session state,
// and the bind that resolves the session's identity, records its binding, and acquires the
// memory module supervisor and the end-to-end encrypted sync runner for durable sessions.

import type { OmoMemorySettings } from "@oh-my-opencode/omo-config-core"
import {
  isAutoAgentValue,
  resolveAutoIdentity,
  resolveMemoryIdentity,
  resolveMemoryRoot,
  type InFlightReads,
} from "@oh-my-opencode/memory-core"

import type { ComponentContext } from "../../extension/types"
import type { SenpiOmoConfigResult } from "../config-resolution"
import {
  MEMORY_BINDING_CUSTOM_TYPE,
  createMemoryBinding,
  isMemorySessionBinding,
  latestMemoryBinding,
  type MemorySessionBinding,
} from "./binding"
import { logBindReconcileFailure } from "./bind-reconcile-log"
import type { MemoryExtensionAPI } from "./capabilities"
import { createMemoryIdentityContext, type MemoryIdentityContext } from "./context"
import { adoptSessionIdentity } from "./identity-adoption"
import { revokeProjectMemoryReads } from "./project-memory-grants"
import { memoryModuleSupervisor } from "./supervisor"
import type { SyncRunner } from "./sync-runner"
import { isOneShotSurface, resolveIdentityRunPaths, type IdentityRunPaths } from "./transient-identity"
import type { createMemoryWiring } from "./wiring"

export type SessionUi = { notify(message: string, level: "error" | "warning"): void }
export type SessionSurface = {
  /**
   * The session's recorded binding. Read through the engine's memoized history fold: a bind that fails
   * closed retries on every `before_agent_start`, and a full-history read there re-parsed the whole
   * transcript each turn (senpi#3110, #15434).
   */
  readonly readLatestBinding: () => Promise<MemorySessionBinding | undefined>
  readonly id: string
  readonly ui?: SessionUi
  readonly hasUI?: boolean
  /** The session's own working directory, reported by the host per event. */
  readonly cwd?: string
}
export type SessionState = {
  readonly enabled: boolean
  readonly ui?: SessionUi
  context?: MemoryIdentityContext
  /** Where this session's identity storage lives; finalized (transient root reclaimed) at shutdown. */
  run?: IdentityRunPaths
  memoryStatusAttempted: boolean
  /** The repository this session holds the sync runner for; released with the binding. */
  syncRepo?: string
  restartNotified: boolean
  conflictNotified: boolean
}

export interface SessionBinderDeps {
  readonly pi: MemoryExtensionAPI
  readonly ctx: ComponentContext
  readonly env: Record<string, string | undefined>
  readonly now: () => number
  readonly cwd: string
  readonly loadConfig: (options?: { readonly cwd?: string }) => SenpiOmoConfigResult
  readonly sessions: Map<string, SessionState>
  readonly wiring: Pick<ReturnType<typeof createMemoryWiring>, "afterBind">
  /** The memory work the session_shutdown drain awaits; the bind-time reconcile floats past the bind, so it is tracked here. */
  readonly work: InFlightReads
  readonly syncRunner: SyncRunner
  readonly isEnabled: (config: OmoMemorySettings) => boolean
  readonly resolveConfig: (loaded: SenpiOmoConfigResult) => OmoMemorySettings
}

export type SessionBinder = (
  surface: SessionSurface,
  eventCtx: unknown,
  options: { readonly existing: SessionState | undefined; readonly verifyRepository: boolean },
) => Promise<void>

export function createSessionBinder(deps: SessionBinderDeps): SessionBinder {
  const { pi, ctx, env, now, cwd, loadConfig, sessions, wiring, syncRunner } = deps
  const warnedSplits = new Set<string>()
  return async (
    surface: SessionSurface,
    eventCtx: unknown,
    options: { readonly existing: SessionState | undefined; readonly verifyRepository: boolean },
  ): Promise<void> => {
    const sessionConfig = deps.resolveConfig(loadConfig({ cwd }))
    const state: SessionState = options.existing ?? {
      enabled: deps.isEnabled(sessionConfig),
      memoryStatusAttempted: false,
      restartNotified: false,
      conflictNotified: false,
      ...(surface.ui === undefined ? {} : { ui: surface.ui }),
    }
    sessions.set(surface.id, state)
    if (!state.enabled) return

    // The identity belongs to the SESSION's workspace, not to whatever directory the host
    // process happens to sit in: one shared host serves sessions from many workspaces (#8556).
    const sessionCwd = surface.cwd ?? cwd
    const memoryRoot = resolveMemoryRoot(env, sessionCwd)
    const resolved = isAutoAgentValue(sessionConfig.agent)
      ? resolveAutoIdentity(sessionCwd, env, sessionConfig.auto_identity)
      : resolveMemoryIdentity(sessionConfig.agent, sessionCwd, env)
    // #15916: this host kept the identity its physical (symlink-resolved) path named, while other
    // hosts of the account bind the canonical id for the same workspace; say so once instead of silently splitting.
    if (resolved.canonicalId !== undefined && !warnedSplits.has(resolved.id)) {
      warnedSplits.add(resolved.id)
      ctx.logger.warn("omo-senpi memory kept a physical-path identity; other devices bind the canonical id", {
        bound: resolved.id,
        canonical: resolved.canonicalId,
      })
    }
    const previous = await surface.readLatestBinding()
    const adoption = adoptSessionIdentity({
      recorded: previous,
      resolved,
      memoryRoot,
      configAgentValue: sessionConfig.agent,
      verifyRepository: options.verifyRepository,
    })
    if (adoption.kind === "conflict") {
      if (!state.conflictNotified) {
        state.conflictNotified = true
        surface.ui?.notify(
          `memory identity conflict: session is bound to ${previous?.identity}, but config resolved ${resolved.id}; restart with the original identity or fork a new session`,
          "error",
        )
        ctx.logger.warn("omo-senpi memory binding failed closed", {
          sessionId: surface.id,
          bound: previous?.identity,
          resolved: resolved.id,
        })
      }
      return
    }
    const identity = adoption.identity
    if (adoption.kind === "rebound") {
      ctx.logger.info("omo-senpi memory identity rebound to the session binding", {
        sessionId: surface.id,
        bound: identity.id,
        resolved: resolved.id,
      })
    }
    const binding = createMemoryBinding({ identity: identity.id, repoPath: identity.paths.repo, boundAt: now() })

    const oneShot = isOneShotSurface({ hasUI: surface.hasUI, env, pi })
    const run = resolveIdentityRunPaths({
      identity: identity.id,
      identityPaths: identity.paths,
      memoryRoot,
      oneShot,
    })
    state.run = run
    state.context = createMemoryIdentityContext({
      identity: identity.id,
      oneShot,
      identityPaths: run.paths,
      durableRoot: run.durableRoot,
      binding,
      projectScope: { memoryRoot, autoIdentity: sessionConfig.auto_identity },
    })
    memoryModuleSupervisor.acquire()
    if (!oneShot) {
      state.syncRepo = identity.paths.repo
      void syncRunner.acquire(identity.id, identity.paths, sessionConfig.sync, {
        profile: sessionConfig.agent,
        projectDir: sessionCwd,
      })
    }
    // Disposable bookkeeping: a session closed without a conversation leaves no file (senpi#3263).
    pi.appendEntry(MEMORY_BINDING_CUSTOM_TYPE, binding, { startupBookkeeping: true })
    // Bind-time reconcile floats past the bind by design, but its rejection must not
    // float: an unhandled rejection is attributed to whatever code is running when it lands.
    const context = state.context
    void deps.work
      .track(() => wiring.afterBind(pi, surface.id, context, eventCtx))
      .catch((error: unknown) => {
        logBindReconcileFailure(ctx.logger, error)
      })
  }
}

export function releaseSession(state: SessionState | undefined, syncRunner?: SyncRunner): void {
  if (state?.context === undefined) return
  revokeProjectMemoryReads(state.context)
  memoryModuleSupervisor.release()
  state.context = undefined
  if (state.syncRepo !== undefined && syncRunner !== undefined) void syncRunner.release(state.syncRepo)
  state.syncRepo = undefined
}

export function readSessionSurface(value: unknown): SessionSurface {
  if (!isRecord(value)) return { readLatestBinding: async () => undefined, id: "unknown-session" }
  const manager = isRecord(value.sessionManager) ? value.sessionManager : undefined
  const getSessionId = manager?.getSessionId
  const reduceHistory = manager?.reduceHistory
  const id = typeof getSessionId === "function" ? Reflect.apply(getSessionId, manager, []) : "unknown-session"
  const readLatestBinding = async (): Promise<MemorySessionBinding | undefined> => {
    if (typeof reduceHistory !== "function") return undefined
    const latest: unknown = await Reflect.apply(reduceHistory, manager, [latestMemoryBinding])
    return isMemorySessionBinding(latest) ? latest : undefined
  }
  const ui = isSessionUi(value.ui) ? value.ui : undefined
  return {
    readLatestBinding,
    id: typeof id === "string" && id.length > 0 ? id : "unknown-session",
    ...(ui === undefined ? {} : { ui }),
    ...(typeof value.hasUI === "boolean" ? { hasUI: value.hasUI } : {}),
    ...(typeof value.cwd === "string" && value.cwd.length > 0 ? { cwd: value.cwd } : {}),
  }
}

function isSessionUi(value: unknown): value is SessionUi {
  return isRecord(value) && typeof value.notify === "function"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
