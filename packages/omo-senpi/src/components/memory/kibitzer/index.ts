// The resident Kibitzer composition: ONE sidecar per bound main session, fed by the parent's hooks.
//
// A hook handler is the only moment the host ctx is alive, so everything the sidecar will ever need
// from it is read (and awaited) right there: the bounded session window (the event cursor and the
// facts candidate collection uses), the branch reader `session_entries` asks on demand, the model
// registry the child threads into its own session, and the hook payload itself. The event goes into
// the session's bounded stream at once; only the candidate collection (a git read of the memory
// corpus) runs detached, over the plain window, and ends in `sidecar.offer` - which wakes the child
// only for a candidate path this sidecar lifetime has not judged. `tool_result` completes the rich
// event and never wakes. Settle is bookkeeping (the branch reader is refreshed, delivery is told the
// turn ended); there is no settle wake. Every settled wake is handed to `observe.ts`, which appends its `wakes.ndjson`
// line beside the child transcript and keeps the diagnostic streak behind the `omo-kibitzer:gate`
// notice. Session shutdown disposes the sidecar - which hands back its machine-wide wake lease -
// releases its sidecar directory and drains delivery. The sidecar is created lazily on the first
// hook of a bound session whose `memory.recall.enabled` is on; that switch is the only way to keep
// it from existing.

import { dirname, resolve } from "node:path"
import { describe } from "./describe-error"
import {
  GitMemoryRepo,
  PendingNudges,
  RecallCorpusCache,
  RecallLedger,
  type RecallNudge,
} from "@oh-my-opencode/memory-core"
import type { ChildModelRegistry } from "@oh-my-opencode/senpi-task"

import type { IdleInjectionCoordinator } from "../../../extension/idle-injection-coordinator"
import type { ComponentLogger, SenpiExtensionAPI } from "../../../extension/types"
import { resolveAgentHome } from "../../agent-home/resolve-agent-home"
import type { SenpiOmoConfigResult } from "../../config-resolution"
import type { MemoryIdentityContext } from "../context"
import type { ProjectMemoryScope } from "../project-memory-nudge"
import { resolveMemoryModelRegistry } from "../model-registry-resolver"
import { isWithin, stableRoots } from "../policy-guard"
import { resolveMemorySessionModel } from "../session-model-resolver"
import { toolArgTexts, ToolArgWindow } from "../recall-query-planner-tools"
import { resolveAgentRecallSettings, type MemoryRecallWiring } from "../recall-wiring"
import { loadSessionWindowRuntime } from "../session-window-runtime-loader"
import type { SessionBranchReader, SessionWindow } from "../session-window"
import { sessionIdFrom } from "../wiring-context"
import { createKibitzerDelivery, type KibitzerDelivery, type KibitzerDeliveryOptions } from "./delivery"
import { registerKibitzerHooks } from "./hooks"
import { createKibitzerObservability, kibitzerSidecarSessionDir } from "./observe"
import { resolveKibitzerSidecarSettings, type KibitzerSidecarSettings } from "./settings"
import { createKibitzerSidecar, type KibitzerSidecar } from "./sidecar"
import { createKibitzerSidecarChildStarter, type KibitzerSidecarChildStarterOptions } from "./sidecar-model"
import { kibitzerOfferSignal, kibitzerWakeSignal, sharedKibitzerTelemetryObservers } from "./wake-observers"
import type { KibitzerWakeOutcome } from "./sidecar-outcome"
import { createKibitzerSidecarTools } from "./tools"
import { createKibitzerWakeSlot } from "./wake-slot"

/** QA seams of the resident child starter: the runner, the session construction, the persona and the task runtime. */
export type KibitzerChildStarterSeams = Pick<
  KibitzerSidecarChildStarterOptions,
  "createRunner" | "createSession" | "loadPersona" | "loadTaskRuntime"
>

/** A session with any of these can read a file's content in its workspace; `find`, `ls` and `glob` only name files. */
const FILE_READING_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "bash", "powershell", "eval"])

/** Presets that let the session read project files without a question. Any other, or none, gives the sidecar no files. */
const FILE_READING_PRESETS: ReadonlySet<string | undefined> = new Set([
  "full-access",
  "workspace",
  "accept-edits",
  "auto",
  "read-only",
])

export interface KibitzerCompositionOptions {
  readonly env: Readonly<Record<string, string | undefined>>
  /** The primary agent's workspace: the sidecar's `read`/`grep` are scoped to it. */
  readonly cwd: () => string
  /** The session's active tools: the sidecar reads files only when the session can. */
  readonly activeTools: () => readonly string[]
  /** The session's permission preset; `undefined` when no permission system runs for it. */
  readonly permissionPreset: () => string | undefined
  readonly loadConfig: (options: { readonly cwd?: string }) => SenpiOmoConfigResult
  readonly resolveContext: (sessionId: string) => MemoryIdentityContext | undefined
  /** The synchronous ctx read and the detached lexical collection over its snapshot. */
  readonly recall: Pick<MemoryRecallWiring, "snapshotSession" | "collectCandidatesFromSnapshot">
  /** Shared with recall so the sidecar's `memory` tool reads the corpus the candidates came from. */
  readonly corpusCache?: RecallCorpusCache
  readonly projectScope?: Pick<ProjectMemoryScope, "recallCorpora" | "sourceFor">
  readonly coordinator?: IdleInjectionCoordinator
  readonly sendMessage: KibitzerDeliveryOptions["sendMessage"]
  readonly appendEntry: (customType: string, data?: unknown) => void
  readonly childStarter?: KibitzerChildStarterSeams
  /** QA seam: every settled wake of every sidecar, after `observe.ts` has recorded it. */
  readonly onWake?: (outcome: KibitzerWakeOutcome, context: MemoryIdentityContext) => void
  readonly logger?: ComponentLogger
}

export interface KibitzerComposition {
  readonly delivery: KibitzerDelivery
  /** Registers the five Kibitzer hooks; call it after the projection and recall-drain handlers. */
  registerHooks(pi: SenpiExtensionAPI): void
  onCompactionAccepted(sessionId: string, context: MemoryIdentityContext | undefined): void
  /** Aborts and disposes the session's sidecar (releasing its wake lease and its directory) and drains its delivery. */
  onSessionShutdown(sessionId: string): Promise<void>
  /** Resolves once every detached collection has ended, every running turn has settled and every wake record is on disk. */
  whenIdle(): Promise<void>
  /** Main sessions that own a live sidecar right now. */
  activeSessions(): readonly string[]
}

export { kibitzerSidecarSessionDir } from "./observe"

/** What a hook reads off the live ctx for the sidecar to use later, once the ctx is gone. */
interface CapturedSession {
  /** Reads the parent's current branch when `session_entries` asks; never retains it. */
  readBranch: SessionBranchReader
  /** The newest registry the hooks saw; the child starter reads it when a child starts. */
  registry: ChildModelRegistry | undefined
  /** The model the session was on at the newest hook. */
  model: ReturnType<typeof resolveMemorySessionModel>
  /** The parent session's project-trust decision, captured from the live hook ctx. */
  projectTrusted: boolean | undefined
  /** The parent session's own agent directory, where its settings and rules lie. */
  agentDir: string | undefined
  /** Where the engine keeps the transcripts of this session and others; empty for one that is not saved. */
  sessionDir: string | undefined
  /** The parent session's own working directory. */
  cwd: string | undefined
  /** Whether the engine says that the opener put no policy of its own on the session. */
  unrestricted: boolean
}

interface SessionSidecar {
  readonly sessionId: string
  readonly context: MemoryIdentityContext
  readonly sidecar: KibitzerSidecar
  readonly captured: CapturedSession
}

type HookKind = "prompt" | "tool_call" | "tool_result"

export function createKibitzerComposition(options: KibitzerCompositionOptions): KibitzerComposition {
  const logger = options.logger
  const corpusCache = options.corpusCache ?? new RecallCorpusCache()
  const argWindow = new ToolArgWindow()
  const sidecars = new Map<string, SessionSidecar>()
  const inFlight = new Set<Promise<void>>()
  const observe = createKibitzerObservability({
    appendEntry: options.appendEntry,
    ...(logger === undefined ? {} : { logger }),
  })
  const delivery = createKibitzerDelivery({
    ledgerFor: (context) => new RecallLedger(context.identityPaths.recallLedger),
    pendingFor: (context) => new PendingNudges(context.identityPaths.recallPending),
    sendMessage: options.sendMessage,
    appendEntry: options.appendEntry,
    ...(options.projectScope === undefined ? {} : { resolveSource: options.projectScope.sourceFor }),
    ...(options.coordinator === undefined ? {} : { coordinator: options.coordinator }),
    ...(logger === undefined ? {} : { logger }),
  })

  function warn(message: string, details: Record<string, unknown>): void {
    logger?.warn(message, details)
  }

  function track(task: () => Promise<void>): void {
    let promise: Promise<void>
    promise = task()
      .catch((error: unknown) => warn("omo-senpi kibitzer offer failed", { error: describe(error) }))
      .finally(() => inFlight.delete(promise))
    inFlight.add(promise)
  }

  // ---- one sidecar per bound main session ----------------------------------------------------

  function sidecarFor(sessionId: string, readBranch: SessionBranchReader): SessionSidecar | undefined {
    const existing = sidecars.get(sessionId)
    if (existing !== undefined) {
      existing.captured.readBranch = readBranch
      return existing
    }
    const context = options.resolveContext(sessionId)
    if (context === undefined) return undefined
    const recall = resolveAgentRecallSettings(
      options.loadConfig({ cwd: options.cwd() }).config.memory,
      context.identity,
    )
    if (!recall.enabled) return undefined
    const created = createSessionSidecar(sessionId, context, resolveKibitzerSidecarSettings(recall), readBranch)
    sidecars.set(sessionId, created)
    return created
  }

  function createSessionSidecar(
    sessionId: string,
    context: MemoryIdentityContext,
    settings: KibitzerSidecarSettings,
    readBranch: SessionBranchReader,
  ): SessionSidecar {
    const cwd = options.cwd()
    const captured: CapturedSession = {
      readBranch,
      registry: undefined,
      model: undefined,
      projectTrusted: undefined,
      agentDir: undefined,
      sessionDir: undefined,
      cwd: undefined,
      unrestricted: false,
    }
    const repo = new GitMemoryRepo({ dir: context.identityPaths.repo, agentId: context.identity })
    const startChild = createKibitzerSidecarChildStarter({
      cwd,
      sessionDir: kibitzerSidecarSessionDir(context.identityPaths.recall, sessionId),
      agentDir: () => captured.agentDir ?? resolveAgentHome({ env: options.env }),
      category: settings.category,
      loadConfig: () => options.loadConfig({ cwd: options.cwd() }).config,
      modelRegistry: () => captured.registry,
      sessionModel: () => captured.model,
      onSessionModel: (notice) => observe.onSessionModel(sessionId, notice),
      projectTrusted: () => captured.projectTrusted,
      ...(logger === undefined ? {} : { logger }),
      ...options.childStarter,
    })
    const memoryRoot = dirname(dirname(resolve(context.durableRoot)))
    // What holds sign-ins, other conversations and everybody's memory is no project file, wherever the session works.
    let closed: { readonly key: string; readonly roots: readonly string[] } | undefined
    const closedRoots = (): readonly string[] | undefined => {
      const { agentDir, sessionDir } = captured
      if (agentDir === undefined || sessionDir === undefined) return undefined
      const directories = [memoryRoot, agentDir, sessionDir].filter((path) => path !== "")
      const key = directories.join("\n")
      if (closed?.key !== key) closed = { key, roots: stableRoots(directories) }
      return closed.roots
    }
    // Nobody can be asked for a background read, so a preset that would ask gives none.
    // A session with a policy of its own can carry file rules omo cannot ask for, so it gives none either. Nor does one
    // that names no working or agent directory: the folder and the rules would be guesses.
    const fileAccess = () =>
      captured.unrestricted &&
      closedRoots() !== undefined &&
      captured.cwd === cwd &&
      FILE_READING_PRESETS.has(options.permissionPreset()) &&
      options.activeTools().some((name) => FILE_READING_TOOLS.has(name))
    const mayRead = (canonicalPath: string) => closedRoots()?.some((root) => isWithin(root, canonicalPath)) === false
    const sidecar = createKibitzerSidecar({
      sessionId,
      startChild,
      fileAccess,
      createTools: (binding) =>
        createKibitzerSidecarTools({
          workspaceRoot: cwd,
          fileAccess,
          mayRead,
          session: { entries: () => captured.readBranch() },
          memory: {
            repo,
            cache: corpusCache,
            queryExpansion: settings.queryExpansion,
            ...(options.projectScope === undefined
              ? {}
              : { projectCorpora: () => options.projectScope?.recallCorpora(sessionId) ?? Promise.resolve([]) }),
          },
          nudge: binding.nudge,
          budget: binding.budget,
        }),
      deliver: (nudges: readonly RecallNudge[]) => delivery.accept(sessionId, context, nudges),
      onWake: (outcome) => {
        observe.onWake(outcome, context, { category: settings.category })
        sharedKibitzerTelemetryObservers().notify(kibitzerWakeSignal(outcome))
        options.onWake?.(outcome, context)
      },
      wakeSlot: createKibitzerWakeSlot({
        locksDirectory: context.identityPaths.locks,
        maxConcurrent: settings.maxConcurrentWakes,
      }),
      toolBudget: settings.toolBudget,
      sidecarMaxTokens: settings.sidecarMaxTokens,
      eventCaps: settings.eventCaps,
      ...(logger === undefined ? {} : { logger }),
    })
    // The directory is owned from this moment: no sweep, from this process or another, may take it.
    observe.own(sessionId, context)
    return { sessionId, context, sidecar, captured }
  }

  // ---- the hook sink: awaited capture, detached offer --------------------------------------

  // A capture awaits its branch read, so two hooks of one session could otherwise land out of order; each
  // session's captures run one after another, in dispatch order, while every handler awaits its own.
  const sinkTails = new Map<string, Promise<void>>()
  function inOrder(eventCtx: unknown, step: () => Promise<void>): Promise<void> {
    const sessionId = sessionIdFrom(eventCtx)
    if (sessionId === undefined) return step()
    const run = (sinkTails.get(sessionId) ?? Promise.resolve()).then(step)
    const tail = run.then(
      () => {},
      () => {},
    )
    sinkTails.set(sessionId, tail)
    void tail.then(() => {
      if (sinkTails.get(sessionId) === tail) sinkTails.delete(sessionId)
    })
    return run
  }

  async function capture(kind: HookKind, payload: unknown, eventCtx: unknown): Promise<void> {
    const registry = resolveMemoryModelRegistry(eventCtx)
    const model = resolveMemorySessionModel(eventCtx)
    const projectTrusted = readProjectTrusted(eventCtx)
    const snapshot = await options.recall.snapshotSession(eventCtx)
    if (snapshot === undefined) return
    const readBranch = (await loadSessionWindowRuntime()).sessionBranchReader(eventCtx)
    if (readBranch === undefined) return
    const record = sidecarFor(snapshot.id, readBranch)
    if (record === undefined) return
    if (registry !== undefined) record.captured.registry = registry
    if (model !== undefined) record.captured.model = model
    if (projectTrusted !== undefined) record.captured.projectTrusted = projectTrusted
    if (isRecord(eventCtx) && typeof eventCtx.agentDir === "string") record.captured.agentDir = eventCtx.agentDir
    if (isRecord(eventCtx) && typeof eventCtx.cwd === "string") record.captured.cwd = eventCtx.cwd
    record.captured.sessionDir = sessionDirectory(eventCtx) ?? record.captured.sessionDir
    record.captured.unrestricted =
      isRecord(eventCtx) && isRecord(eventCtx.session) && eventCtx.session.grants === undefined
    let extraTexts: readonly string[]
    switch (kind) {
      case "prompt":
        record.sidecar.events.onPrompt(payload, snapshot)
        extraTexts = promptTexts(payload)
        break
      case "tool_call":
        record.sidecar.events.onToolCall(payload, snapshot)
        if (isToolCallPayload(payload)) argWindow.push(snapshot.id, toolArgTexts(payload.toolName, payload.input))
        extraTexts = argWindow.texts(snapshot.id)
        break
      case "tool_result":
        record.sidecar.events.onToolResult(payload, snapshot)
        return
      default:
        return kind satisfies never
    }
    track(() => offer(record, snapshot, extraTexts))
  }

  /** Detached: touches nothing but the plain window, then lets the sidecar decide whether to wake. */
  async function offer(record: SessionSidecar, snapshot: SessionWindow, extraTexts: readonly string[]): Promise<void> {
    const collected = await options.recall.collectCandidatesFromSnapshot(snapshot, extraTexts)
    if (collected === undefined || collected.sessionId !== record.sessionId) return
    const result = await record.sidecar.offer({
      candidates: collected.candidates,
      surfaced: collected.surfaced,
      maxItems: collected.maxItems,
    })
    sharedKibitzerTelemetryObservers().notify(kibitzerOfferSignal(record.sessionId, result))
  }

  async function onSettled(eventCtx: unknown): Promise<void> {
    const record = sidecars.get(sessionIdFrom(eventCtx) ?? "")
    const readBranch = (await loadSessionWindowRuntime()).sessionBranchReader(eventCtx)
    if (record !== undefined && readBranch !== undefined) record.captured.readBranch = readBranch
  }

  return {
    delivery,
    registerHooks(pi): void {
      registerKibitzerHooks(pi, {
        env: options.env,
        sink: {
          onPrompt: (payload, eventCtx) => inOrder(eventCtx, () => capture("prompt", payload, eventCtx)),
          onToolCall: (payload, eventCtx) => inOrder(eventCtx, () => capture("tool_call", payload, eventCtx)),
          onToolResult: (payload, eventCtx) => inOrder(eventCtx, () => capture("tool_result", payload, eventCtx)),
          onSettled: (eventCtx) => inOrder(eventCtx, () => onSettled(eventCtx)),
        },
        // The hook does not await delivery (#13074); whenIdle still waits for it.
        delivery: {
          ...delivery,
          onToolResult: (sessionId, context, eventCtx) => {
            const pending = delivery.onToolResult(sessionId, context, eventCtx)
            const settled: Promise<void> = pending
              .then(
                () => {},
                () => {},
              )
              .finally(() => inFlight.delete(settled))
            inFlight.add(settled)
            return pending
          },
        },
        resolveContext: options.resolveContext,
        resolveSessionId: sessionIdFrom,
        ...(logger === undefined ? {} : { logger }),
      })
    },
    onCompactionAccepted(sessionId, context): void {
      // The sidecar keeps its own context across a parent compaction; only the held nudges, judged
      // against the transcript the compaction rewrote, are dropped by delivery.
      if (context !== undefined) void delivery.onCompactionAccepted(sessionId, context)
    },
    async onSessionShutdown(sessionId): Promise<void> {
      const record = sidecars.get(sessionId)
      sidecars.delete(sessionId)
      argWindow.clear(sessionId)
      if (record !== undefined) {
        await record.sidecar.shutdown()
        await observe.onSessionShutdown(sessionId, record.context)
      }
      delivery.onSessionShutdown(sessionId)
    },
    async whenIdle(): Promise<void> {
      while (inFlight.size > 0) await Promise.all([...inFlight])
      await Promise.all([...sidecars.values()].map((record) => record.sidecar.whenIdle()))
      await observe.whenIdle()
    },
    activeSessions: () => [...sidecars.keys()],
  }
}

function sessionDirectory(eventCtx: unknown): string | undefined {
  const manager = isRecord(eventCtx) ? eventCtx.sessionManager : undefined
  if (!isRecord(manager) || typeof manager.getSessionDir !== "function") return undefined
  const directory: unknown = Reflect.apply(manager.getSessionDir, manager, [])
  return typeof directory === "string" ? directory : undefined
}

function promptTexts(payload: unknown): readonly string[] {
  if (typeof payload === "string") return [payload]
  return isRecord(payload) && typeof payload.prompt === "string" ? [payload.prompt] : []
}

function isToolCallPayload(
  value: unknown,
): value is { readonly toolName: string; readonly input: Record<string, unknown> } {
  return isRecord(value) && typeof value.toolName === "string" && isRecord(value.input)
}

function readProjectTrusted(eventCtx: unknown): boolean | undefined {
  if (!isRecord(eventCtx) || typeof eventCtx["isProjectTrusted"] !== "function") return undefined
  const trusted: unknown = Reflect.apply(eventCtx["isProjectTrusted"], eventCtx, [])
  return typeof trusted === "boolean" ? trusted : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
