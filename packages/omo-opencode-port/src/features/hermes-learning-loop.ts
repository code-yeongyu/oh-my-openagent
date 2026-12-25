// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/review_signals.py (trigger
// counters and due signals), agent/turn_finalizer.py (counter reset,
// post_llm_call review signals), agent/background_review.py
// (background review fork, dispatch-side tool whitelist, runtime
// routing, memory-write provenance, media gate),
// run_agent.py::_spawn_background_review_now + review idle queue
// (spawn chokepoint, deferral, preemption, requeue caps),
// gateway/session_refine.py (explicit /refine),
// trajectory_compressor.py (offline compressor, delegated to the W3
// hermes-retention implementation, never reimplemented here).
// W4 rows H030-H039 (S1-R01..R10). The review fork is dispatched ONLY
// through PromptGatePort; the clock is injected and ticks are driven
// by the caller (the daemon), never by in-process timers.

import { defineFeature, type FeatureContext, type MicroFeature, type PromptGatePort } from "../kernel/micro-feature.ts"
import { resolveHermesAuxTask, type HermesAuxConfig, type HermesAuxRouteUnit } from "./hermes-aux-router.ts"
import { MEMORY_ROUTING_POLICY, isMemoryNudgeDue } from "./hermes-memory-layers.ts"
import { compressTrajectory, type TrajectoryMessage, type TrajectorySummarizer } from "./hermes-retention.ts"

export const HERMES_MEMORY_REVIEW_PROMPT = [
  "Review the conversation above. Should any durable memory be saved or updated?",
  "Save only facts grounded in a user message or tool result. Use the LEFT/RIGHT store routing below; one fact goes to one store.",
  MEMORY_ROUTING_POLICY,
].join("\n")

export const HERMES_SKILL_REVIEW_PROMPT = [
  "Review the conversation above. Should any skill be created or updated from what was learned here?",
  "Write skills only through skill_manage, after reading the existing skill file first.",
].join("\n")

export const HERMES_COMBINED_REVIEW_PROMPT = [
  HERMES_MEMORY_REVIEW_PROMPT,
  HERMES_SKILL_REVIEW_PROMPT,
  "Answer for both scopes in one pass.",
].join("\n")

export type HermesReviewScope = "memory" | "skill" | "combined"

export function hermesReviewPromptForScope(scope: HermesReviewScope): string {
  if (scope === "memory") return HERMES_MEMORY_REVIEW_PROMPT
  if (scope === "skill") return HERMES_SKILL_REVIEW_PROMPT
  return HERMES_COMBINED_REVIEW_PROMPT
}

// ---------------------------------------------------------------------------
// R02: trigger counters and due signals
// ---------------------------------------------------------------------------

export const HERMES_DEFAULT_MEMORY_NUDGE_INTERVAL = 10
export const HERMES_DEFAULT_SKILL_NUDGE_INTERVAL = 10

export interface HermesReviewSignalState {
  turnsSinceMemory: number
  itersSinceSkill: number
  memoryInterval: number
  skillInterval: number
}

export interface HermesReviewSignals {
  memoryDue: boolean
  skillDue: boolean
  scope: HermesReviewScope | undefined
  turnsSinceMemory: number
  itersSinceSkill: number
}

export function createHermesReviewCounters(config: { memoryInterval?: number; skillInterval?: number } = {}): HermesReviewSignalState {
  return {
    turnsSinceMemory: 0,
    itersSinceSkill: 0,
    memoryInterval: config.memoryInterval ?? HERMES_DEFAULT_MEMORY_NUDGE_INTERVAL,
    skillInterval: config.skillInterval ?? HERMES_DEFAULT_SKILL_NUDGE_INTERVAL,
  }
}

export function hermesSkillReviewDue(state: HermesReviewSignalState, validToolNames: readonly string[]): boolean {
  if (!validToolNames.includes("skill_manage")) return false
  return state.itersSinceSkill >= state.skillInterval
}

/**
 * Due-signal evaluation (R02). Evaluating the skill signal consumes it
 * (the finalizer resets _iters_since_skill to 0 when due); the memory
 * counter resets when the fork actually consumes the signal via
 * consumeHermesReviewSignals.
 */
export function evaluateHermesReviewSignals(
  state: HermesReviewSignalState,
  validToolNames: readonly string[],
): HermesReviewSignals {
  const memoryDue = isMemoryNudgeDue(state.turnsSinceMemory, state.memoryInterval)
  const skillDue = hermesSkillReviewDue(state, validToolNames)
  if (skillDue) state.itersSinceSkill = 0
  const scope: HermesReviewScope | undefined = memoryDue && skillDue ? "combined" : memoryDue ? "memory" : skillDue ? "skill" : undefined
  return { memoryDue, skillDue, scope, turnsSinceMemory: state.turnsSinceMemory, itersSinceSkill: state.itersSinceSkill }
}

export function consumeHermesReviewSignals(state: HermesReviewSignalState, signals: HermesReviewSignals): void {
  if (signals.memoryDue) state.turnsSinceMemory = 0
}

// ---------------------------------------------------------------------------
// R03: enable gates (fail-open config)
// ---------------------------------------------------------------------------

export interface HermesBackgroundReviewSettings {
  enabled: boolean
  warnings: string[]
  extraTools: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Fail-open settings (R03): broken auxiliary.background_review config
 * leaves the review ON with a warning, matching the source default.
 */
export function resolveHermesBackgroundReviewSettings(config: unknown): HermesBackgroundReviewSettings {
  const warnings: string[] = []
  let enabled = true
  const extraTools: string[] = []
  try {
    if (isRecord(config)) {
      const aux = isRecord(config["auxiliary"]) ? config["auxiliary"] : undefined
      const block = isRecord(aux?.["background_review"]) ? aux["background_review"] : isRecord(config["background_review"]) ? config["background_review"] : undefined
      if (block !== undefined) {
        if (block["enabled"] === false) enabled = false
        else if (block["enabled"] !== undefined && block["enabled"] !== true) {
          warnings.push("auxiliary.background_review.enabled is malformed; background review stays enabled (fail-open)")
        }
        if (Array.isArray(block["extra_tools"])) {
          for (const t of block["extra_tools"]) if (typeof t === "string") extraTools.push(t)
        } else if (block["extra_tools"] !== undefined) {
          warnings.push("auxiliary.background_review.extra_tools is malformed; ignoring it")
        }
      }
    }
  } catch {
    warnings.push("background review config could not be parsed; background review stays enabled (fail-open)")
    enabled = true
  }
  return { enabled, warnings, extraTools }
}

export interface HermesReviewGateDecision {
  allowed: boolean
  reason: string
}

/** Automatic-review gates (R03). Explicit /refine bypasses this entirely (R07). */
export function hermesReviewGateDecision(input: {
  enabled: boolean
  safeWorker?: boolean
  finiteTurn?: boolean
  delegatedChild?: boolean
  skipBackgroundReview?: boolean
  hosted?: boolean
}): HermesReviewGateDecision {
  if (!input.enabled) return { allowed: false, reason: "background_review_disabled" }
  if (input.safeWorker === true) return { allowed: false, reason: "safe_worker" }
  if (input.finiteTurn === true) return { allowed: false, reason: "finite_turn" }
  if (input.delegatedChild === true) return { allowed: false, reason: "delegated_child" }
  if (input.skipBackgroundReview === true) return { allowed: false, reason: "skip_background_review" }
  if (input.hosted === true) return { allowed: false, reason: "hosted_scope" }
  return { allowed: true, reason: "allowed" }
}

// ---------------------------------------------------------------------------
// R01: background review fork through PromptGatePort only
// ---------------------------------------------------------------------------

export interface HermesReviewForkRequest {
  sessionID: string
  scope: HermesReviewScope
  /** Monotonic per-session counter epoch: the dedupe marker ingredient. */
  epoch: number
  conversationSnapshot?: string
}

export interface HermesReviewForkResult {
  status: "dispatched" | "skipped-active" | "skipped-duplicate" | "failed"
  restored?: boolean
  error?: string
  marker: string
  scope: HermesReviewScope
}

/**
 * Spawns the review fork by injecting the review prompt through the
 * PromptGatePort ONLY (R01). Concurrent duplicate spawns collapse to
 * one dispatch via the gate's marker dedupe + per-session reserve.
 */
export async function spawnHermesBackgroundReview(
  injector: PromptGatePort,
  request: HermesReviewForkRequest,
): Promise<HermesReviewForkResult> {
  const marker = `background-review:${request.sessionID}:${request.scope}:${request.epoch}`
  const text = request.conversationSnapshot !== undefined && request.conversationSnapshot !== ""
    ? `${hermesReviewPromptForScope(request.scope)}\n\nConversation snapshot:\n${request.conversationSnapshot}`
    : hermesReviewPromptForScope(request.scope)
  const result = await injector.inject({ sessionID: request.sessionID, text, marker, source: "hermes-background-review" })
  return { status: result.status, ...(result.restored !== undefined ? { restored: result.restored } : {}), ...(result.error !== undefined ? { error: result.error } : {}), marker, scope: request.scope }
}

// ---------------------------------------------------------------------------
// R04: fork tool whitelist (dispatch-side only)
// ---------------------------------------------------------------------------

export const HERMES_REVIEW_READ_TOOLS = ["read_file", "search_files"] as const

export function hermesReviewToolWhitelist(input: {
  memoryDue: boolean
  skillDue: boolean
  memoryEnabled?: boolean
  userProfileEnabled?: boolean
  extraTools?: readonly string[]
}): Set<string> {
  const allowed = new Set<string>(["skill_manage", ...HERMES_REVIEW_READ_TOOLS])
  if (input.memoryDue && input.memoryEnabled !== false && input.userProfileEnabled !== false) {
    allowed.add("memory")
  }
  for (const t of input.extraTools ?? []) allowed.add(t)
  return allowed
}

export function assertHermesForkToolAllowed(
  tool: string,
  whitelist: ReadonlySet<string>,
): { allowed: true } | { allowed: false; error: string } {
  if (whitelist.has(tool)) return { allowed: true }
  const substitute = whitelist.has("skill_manage") && (tool === "write_file" || tool === "patch") ? "; use skill_manage instead (read-before-write is enforced there)" : ""
  return { allowed: false, error: `tool '${tool}' is denied in the review fork${substitute}` }
}

// ---------------------------------------------------------------------------
// R05: fork runtime routing through the aux router
// ---------------------------------------------------------------------------

export interface HermesReviewRuntime {
  routed: boolean
  route: HermesAuxRouteUnit
  warning?: string
}

export function resolveHermesReviewRuntime(input: {
  parentRoute: HermesAuxRouteUnit
  config?: HermesAuxConfig & Record<string, unknown>
}): HermesReviewRuntime {
  const aux = input.config?.["auxiliary"]
  const block = isRecord(aux) && isRecord(aux["background_review"]) ? aux["background_review"] : undefined
  const namesRoute = block !== undefined && (
    (typeof block["provider"] === "string" && block["provider"] !== "" && block["provider"] !== "auto") ||
    (typeof block["model"] === "string" && block["model"] !== "" && block["model"] !== "auto") ||
    block["base_url"] !== undefined ||
    block["baseUrl"] !== undefined
  )
  if (!namesRoute) return { routed: false, route: input.parentRoute }
  const resolution = resolveHermesAuxTask("background_review", { auxiliary: { background_review: block as never }, main: input.parentRoute })
  const route = resolution.pinned ?? resolution.candidates[0] ?? input.parentRoute
  const differs = route.model !== input.parentRoute.model || route.profileId !== input.parentRoute.profileId || route.baseUrl !== input.parentRoute.baseUrl
  if (!differs) {
    return { routed: false, route: input.parentRoute, warning: "background_review routing fell back to the main model" }
  }
  return { routed: true, route }
}

export class HermesReviewRoutingWarner {
  private readonly warned = new Set<string>()
  warn(key: string, message: string, log: (msg: string) => void): void {
    if (this.warned.has(key)) return
    this.warned.add(key)
    log(message)
  }
}

// ---------------------------------------------------------------------------
// R06: idle deferral + preemption (pure state machine, injected clock)
// ---------------------------------------------------------------------------

export const HERMES_REVIEW_CANCEL_TIMEOUT_MS = 2_000
export const HERMES_REVIEW_MAX_REQUEUES = 3
export const HERMES_BACKGROUND_WORK_WAIT_MS = 120_000

export interface HermesReviewQueueJob {
  id: string
  scope: HermesReviewScope
  explicit: boolean
  enqueuedAtMs: number
  requeues: number
  state: "queued" | "running" | "cancel-requested" | "done" | "dropped"
  runningSinceMs?: number
  cancelRequestedAtMs?: number
}

export interface HermesReviewQueueTick {
  dispatch: HermesReviewQueueJob[]
  cancelRequested: HermesReviewQueueJob[]
  dropped: HermesReviewQueueJob[]
  /** Automatic jobs still parked because a user turn is active. */
  deferred: HermesReviewQueueJob[]
}

export function turnWaitsForBackgroundWork(input: { personTurn: boolean; runningBackground: boolean }): number {
  if (input.personTurn) return 0
  return input.runningBackground ? HERMES_BACKGROUND_WORK_WAIT_MS : 0
}

export class HermesReviewIdleQueue {
  private readonly jobs = new Map<string, HermesReviewQueueJob>()
  private seq = 0

  enqueue(scope: HermesReviewScope, opts: { explicit?: boolean; nowMs: number }): HermesReviewQueueJob {
    this.seq += 1
    const job: HermesReviewQueueJob = {
      id: `review-${this.seq}`,
      scope,
      explicit: opts.explicit === true,
      enqueuedAtMs: opts.nowMs,
      requeues: 0,
      state: "queued",
    }
    this.jobs.set(job.id, job)
    return job
  }

  get(id: string): HermesReviewQueueJob | undefined {
    const job = this.jobs.get(id)
    return job === undefined ? undefined : { ...job }
  }

  list(): HermesReviewQueueJob[] {
    return [...this.jobs.values()].map((j) => ({ ...j }))
  }

  markRunning(id: string, nowMs: number): void {
    const job = this.jobs.get(id)
    if (job === undefined) return
    job.state = "running"
    job.runningSinceMs = nowMs
  }

  markDone(id: string): void {
    const job = this.jobs.get(id)
    if (job === undefined) return
    job.state = "done"
  }

  /**
   * One daemon-driven tick. A live user turn defers automatic jobs and
   * preempts a running automatic fork (cancel requested now, dropped
   * or requeued once the cancel lands past the 2s budget); explicit
   * /refine jobs are never deferred or preempted.
   */
  tick(nowMs: number, opts: { activeUserTurn: boolean }): HermesReviewQueueTick {
    const dispatch: HermesReviewQueueJob[] = []
    const cancelRequested: HermesReviewQueueJob[] = []
    const dropped: HermesReviewQueueJob[] = []
    const deferred: HermesReviewQueueJob[] = []
    for (const job of this.jobs.values()) {
      if (job.state === "running" && !job.explicit && opts.activeUserTurn) {
        job.state = "cancel-requested"
        job.cancelRequestedAtMs = nowMs
        cancelRequested.push({ ...job })
        continue
      }
      if (job.state === "cancel-requested" && job.cancelRequestedAtMs !== undefined && nowMs - job.cancelRequestedAtMs >= HERMES_REVIEW_CANCEL_TIMEOUT_MS) {
        if (job.requeues >= HERMES_REVIEW_MAX_REQUEUES) {
          job.state = "dropped"
          dropped.push({ ...job })
        } else {
          job.requeues += 1
          job.state = "queued"
          job.runningSinceMs = undefined
          job.cancelRequestedAtMs = undefined
          deferred.push({ ...job })
        }
        continue
      }
      if (job.state === "queued") {
        if (!job.explicit && opts.activeUserTurn) {
          deferred.push({ ...job })
          continue
        }
        job.state = "running"
        job.runningSinceMs = nowMs
        dispatch.push({ ...job })
      }
    }
    return { dispatch, cancelRequested, dropped, deferred }
  }
}

// ---------------------------------------------------------------------------
// R07: explicit /refine review
// ---------------------------------------------------------------------------

export interface HermesRefineMediaEvidence {
  path: string
  kind: string
}

export function planHermesRefineReview(input: {
  sessionID: string
  focusText?: string
  media?: readonly HermesRefineMediaEvidence[]
  /** Exact-name media gate dep; required when media evidence is present. */
  checkReviewMedia?: (media: readonly HermesRefineMediaEvidence[]) => { ok: true } | { ok: false; error: string }
}): { ok: true; request: HermesReviewForkRequest & { explicit: true } } | { ok: false; code: string; error: string } {
  if (input.media !== undefined && input.media.length > 0) {
    if (input.checkReviewMedia === undefined) {
      return { ok: false, code: "review_media_gate_missing", error: "/refine with media evidence requires the checkReviewMedia dependency; refusing by exact name" }
    }
    const gate = input.checkReviewMedia(input.media)
    if (!gate.ok) return { ok: false, code: "review_media_refused", error: gate.error }
  }
  const snapshot = input.focusText !== undefined && input.focusText.trim() !== "" ? `Focus: ${input.focusText.trim()}` : undefined
  return {
    ok: true,
    request: {
      sessionID: input.sessionID,
      scope: "combined",
      epoch: 0,
      ...(snapshot !== undefined ? { conversationSnapshot: snapshot } : {}),
      explicit: true,
    },
  }
}

// ---------------------------------------------------------------------------
// R08: offline trajectory compressor (delegated, never reimplemented)
// ---------------------------------------------------------------------------

export async function compressHermesReviewTrajectory(
  messages: readonly TrajectoryMessage[],
  opts: { summarize?: TrajectorySummarizer; targetMaxTokens?: number; summaryTargetTokens?: number; protectLastTurns?: number },
) {
  return compressTrajectory(messages, opts)
}

// ---------------------------------------------------------------------------
// R09: in-loop skill authoring trigger surface (signal emission only)
// ---------------------------------------------------------------------------

export interface HermesSkillAuthoringSignal {
  type: "skill_authoring_due"
  itersSinceSkill: number
}

export function hermesSkillAuthoringSignal(state: HermesReviewSignalState, validToolNames: readonly string[]): HermesSkillAuthoringSignal | undefined {
  if (!hermesSkillReviewDue(state, validToolNames)) return undefined
  return { type: "skill_authoring_due", itersSinceSkill: state.itersSinceSkill }
}

// ---------------------------------------------------------------------------
// R10: memory-write provenance + unattended-delete gate
// ---------------------------------------------------------------------------

export interface HermesMemoryWriteMetadata {
  write_origin: string
  execution_context: string
  unattended: boolean
}

export function buildHermesMemoryWriteMetadata(origin: "background_review" | "user_turn" | "explicit_refine"): HermesMemoryWriteMetadata {
  return {
    write_origin: origin,
    execution_context: origin === "user_turn" ? "main" : "fork",
    unattended: origin === "background_review",
  }
}

export type HermesBackgroundMemoryAction = "add" | "replace" | "remove" | "patch"

/** Automatic-review memory ops: add-only unattended; replace/remove/patch stage for approval. */
export function gateHermesBackgroundMemoryOp(action: HermesBackgroundMemoryAction, opts: { automatic: boolean }): { staged: boolean; requiresApproval: boolean } {
  if (!opts.automatic) return { staged: false, requiresApproval: false }
  if (action === "add") return { staged: false, requiresApproval: false }
  return { staged: true, requiresApproval: true }
}

export function gateOrStageHermesBackgroundBatch(
  ops: readonly HermesBackgroundMemoryAction[],
  opts: { automatic: boolean },
): { applicable: HermesBackgroundMemoryAction[]; staged: HermesBackgroundMemoryAction[] } {
  const applicable: HermesBackgroundMemoryAction[] = []
  const staged: HermesBackgroundMemoryAction[] = []
  for (const op of ops) {
    const gate = gateHermesBackgroundMemoryOp(op, opts)
    if (gate.staged) staged.push(op)
    else applicable.push(op)
  }
  return { applicable, staged }
}

export function parseHermesLearningLoopConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

export interface HermesLearningLoopFeatureDeps {
  memoryInterval?: number
  skillInterval?: number
  summarize?: TrajectorySummarizer
}

/**
 * hermes-learning-loop microlith (services-only, zero tools).
 * Provides `hermes-learning-loop`: counters, gates, the PromptGatePort
 * fork spawner, the idle queue, and the /refine planner.
 */
export function createHermesLearningLoopFeature(deps: HermesLearningLoopFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  const counters = createHermesReviewCounters({ memoryInterval: deps.memoryInterval, skillInterval: deps.skillInterval })
  const queue = new HermesReviewIdleQueue()
  return defineFeature<Record<string, unknown>>({
    name: "hermes-learning-loop",
    apiVersion: 1,
    provides: ["hermes-learning-loop"],
    configSchema: { parse: parseHermesLearningLoopConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        counters,
        queue,
        evaluate: (validToolNames: readonly string[]) => evaluateHermesReviewSignals(counters, validToolNames),
        consume: (signals: HermesReviewSignals) => consumeHermesReviewSignals(counters, signals),
        recordUserTurn: () => {
          counters.turnsSinceMemory += 1
        },
        recordToolIteration: () => {
          counters.itersSinceSkill += 1
        },
        settings: (config?: unknown) => resolveHermesBackgroundReviewSettings(config ?? ctx.config),
        spawnReview: (request: HermesReviewForkRequest) => spawnHermesBackgroundReview(ctx.injector, request),
        whitelist: hermesReviewToolWhitelist,
        compressTrajectory: (messages: readonly TrajectoryMessage[]) => compressHermesReviewTrajectory(messages, { summarize: deps.summarize }),
      }
      ctx.services.set("hermes-learning-loop", service)
      ctx.log("hermes-learning-loop ready", {})
      return {}
    },
  })
}
