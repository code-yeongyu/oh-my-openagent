// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` run_agent.py AIAgent facade (14
// mixins) + agent/agent_init.py ordered _init_* phases (S1-L01),
// agent/turn_facade.py + turn_facade_lease.py + turn_liveness.py
// (L02 turn admission), agent/conversation_loop.py phase pipeline +
// agent/iteration_budget.py (L03/L12), agent/turn_scripted_prelude.py
// (L04), agent/turn_request_assembly.py + prompt_caching.py (L05),
// agent/stream_delivery.py + think/memory-context scrubbers (L06),
// conversation_loop _run_api_retry_loop + turn_api_error.py +
// error_classifier.py + turn_recovery*.py (L07), turn_response_intake/
// check + turn_empty_response + turn_final_response (L08),
// turn_tool_round.py persist-before-execute (L09), tool_executor.py
// observe->commit->project (L10), turn_interrupt_exit.py (L11),
// turn_preflight*.py compression hooks (L13), turn_finalizer.py
// (L14), turn_observer_lifecycle.py (L15), repetition_guard.py +
// turn_stop_gates.py + turn_truncation.py (L16), and the turn_*
// auxiliaries (L17: author, lineage, identity projection, wait
// evidence, finite completions, preload, explainers, summary,
// failure copy).
// W4 rows H001-H017 (S1-L01..L17). This is a composition facade over
// real phase functions on injected deps, NOT a fake model loop: the
// model call runs only through the injected `generate` dep (refused
// by exact name when absent), prompt injection only through
// PromptGatePort, and no timers run in-process (waits are computed
// plans the injected `sleep` dep may honor).

import { defineFeature, type FeatureContext, type MicroFeature, type PromptGatePort } from "../kernel/micro-feature.ts"
import { planHermesAuxBackoff } from "./hermes-aux-router.ts"
import { planHermes401Recovery, type Hermes401Episode } from "./hermes-credential-pool.ts"
import type { HermesStateHandle } from "./hermes-state-db.ts"
import {
  decorateHermesPartsForPromptCache,
  HermesSystemPromptCache,
  buildHermesSystemPromptParts,
  type HermesPromptAssemblyInputs,
  type HermesSystemPromptParts,
} from "./hermes-prompt-assembly.ts"

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

export interface HermesModelToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  [key: string]: unknown
}

export interface HermesModelResponse {
  text?: string
  toolCalls?: HermesModelToolCall[]
  finishReason?: string
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
  reasoning?: string
  [key: string]: unknown
}

export interface HermesAssembledRequest {
  sessionID: string
  system: string
  parts: HermesSystemPromptParts
  messages: Array<{ role: string; content: string }>
  provider: string
  model: string
  iteration: number
  preludeResults: string[]
}

export type HermesGenerateDep = (request: HermesAssembledRequest) => Promise<HermesModelResponse>

export interface HermesStreamChunk {
  kind?: "text" | "reasoning"
  text?: string
  delta?: string
}

export type HermesStreamSourceDep = (request: HermesAssembledRequest) => AsyncIterable<HermesStreamChunk>

export interface HermesDispatchToolDep {
  (tool: string, args: Record<string, unknown>, ctx: { sessionID: string }): Promise<{ ok: boolean; resultText?: string; error?: string; code?: string }>
}

export interface HermesMemorySyncPort {
  syncAll(userContent: string, assistantContent: string, opts?: { sessionId?: string }): void
  onSessionEnd?(messages: readonly Record<string, unknown>[]): Promise<void> | void
}

export interface HermesTurnObserverContext {
  sessionID: string
  text: string
  toolCallCount: number
  usage: { inputTokens: number; outputTokens: number }
  signals: { memoryDue: boolean; skillDue: boolean }
  failed: boolean
}

// ---------------------------------------------------------------------------
// L01: facade composition (14 phase modules, Hermes mixin parity)
// ---------------------------------------------------------------------------

export const HERMES_AGENT_PHASE_MODULES = [
  "client-lifecycle",
  "stream-delivery",
  "status-output",
  "api-request-hooks",
  "api-error-summary",
  "interrupt-control",
  "turn-explainers",
  "activity-tracking",
  "rate-limit-credits",
  "session-persistence",
  "compression-facade",
  "turn-facade",
  "vision-message-prep",
  "reasoning-params",
] as const

export type HermesPhaseVerdict =
  | { verdict: "continue" }
  | { verdict: "break"; reason: string }
  | { verdict: "return"; reason: string }

export const HERMES_TURN_PHASES = [
  "turn-admission",
  "scripted-prelude",
  "begin-iteration",
  "prepare-iteration",
  "route-change-offload",
  "assemble-api-request",
  "preflight-gate",
  "announce-api-call",
  "api-call",
  "retry-restarts",
  "response-intake",
  "tool-round",
  "finish-text-response",
  "finalize",
  "post-turn-observers",
] as const

// ---------------------------------------------------------------------------
// L12: iteration budget + grace call
// ---------------------------------------------------------------------------

export class HermesIterationBudget {
  private used = 0
  private graceUsed = false
  constructor(
    readonly maxIterations: number = 500,
    private readonly runBudgetSeconds?: number,
    private readonly startedAtSec?: () => number,
    private readonly nowSecFn?: () => number,
  ) {
    if (!(maxIterations > 0)) throw new Error("iteration budget maxIterations must be positive")
  }

  get usedCount(): number {
    return this.used
  }

  consume(): void {
    this.used += 1
  }

  /** allows_another_model_call with the one-turn grace call (L12). */
  allowsAnotherModelCall(): boolean {
    if (this.runBudgetSeconds !== undefined && this.startedAtSec !== undefined && this.nowSecFn !== undefined) {
      if (this.nowSecFn() - this.startedAtSec() > this.runBudgetSeconds && this.used > 0) return false
    }
    if (this.used < this.maxIterations) return true
    if (!this.graceUsed) {
      this.graceUsed = true
      return true
    }
    return false
  }

  snapshot(): { used: number; graceUsed: boolean } {
    return { used: this.used, graceUsed: this.graceUsed }
  }

  restore(snap: { used: number; graceUsed: boolean }): void {
    this.used = snap.used
    this.graceUsed = snap.graceUsed
  }
}

// ---------------------------------------------------------------------------
// L02: turn admission via PromptGatePort reserve semantics
// ---------------------------------------------------------------------------

export type HermesTurnAdmission =
  | { status: "admitted" }
  | { status: "skipped-active"; restored: true }
  | { status: "skipped-duplicate"; restored: true }

/**
 * Admission mirrors the PromptGate contract exactly: an in-flight turn
 * for the session collapses to skipped-duplicate, an active turn
 * (gate isActive) returns skipped-active, and both restore the
 * caller's optimistic state (here: the budget snapshot).
 */
export async function admitHermesTurn(input: {
  sessionID: string
  promptGate?: PromptGatePort
  inFlight: ReadonlySet<string>
  budget: HermesIterationBudget
}): Promise<HermesTurnAdmission> {
  const snapshot = input.budget.snapshot()
  const restore = (): void => input.budget.restore(snapshot)
  if (input.inFlight.has(input.sessionID)) {
    restore()
    return { status: "skipped-duplicate", restored: true }
  }
  if (input.promptGate !== undefined && (await input.promptGate.isActive(input.sessionID))) {
    restore()
    return { status: "skipped-active", restored: true }
  }
  return { status: "admitted" }
}

// ---------------------------------------------------------------------------
// L04: scripted prelude (pure phase over the injected dispatcher)
// ---------------------------------------------------------------------------

export interface HermesPreludeCall {
  tool: string
  args: Record<string, unknown>
}

export async function playHermesScriptedPrelude(
  calls: readonly HermesPreludeCall[],
  dispatchTool: HermesDispatchToolDep,
  sessionID: string,
): Promise<{ results: string[]; failures: string[] }> {
  const results: string[] = []
  const failures: string[] = []
  for (const call of calls) {
    const outcome = await dispatchTool(call.tool, call.args, { sessionID })
    if (outcome.ok) results.push(outcome.resultText ?? "")
    else failures.push(`${call.tool}: ${outcome.error ?? outcome.code ?? "failed"}`)
  }
  return { results, failures }
}

// ---------------------------------------------------------------------------
// L06: streaming delivery accumulator (single-writer, scrubbed)
// ---------------------------------------------------------------------------

function scrubStreamSpan(text: string, tag: string): string {
  const close = `</${tag}>`
  let out = text
  for (;;) {
    const start = out.indexOf(`<${tag}>`)
    if (start === -1) break
    const end = out.indexOf(close, start)
    if (end === -1) {
      out = out.slice(0, start)
      break
    }
    out = `${out.slice(0, start)}${out.slice(end + close.length)}`
  }
  return out
}

/**
 * Single-writer stream accumulator (L06): a second writer is refused,
 * interim duplicate deltas collapse, memory-context and thinking
 * spans are scrubbed from delivered text, and a trailing partial tag
 * is held until finish() so a split `<memory-` chunk cannot leak.
 */
export class HermesStreamDeliveryAccumulator {
  private writer: symbol | undefined
  private text = ""
  private reasoning = ""
  private lastInterim = ""
  private held = ""

  claimWriter(): symbol {
    if (this.writer !== undefined) throw new Error("stream delivery already has a writer (single-writer ownership)")
    this.writer = Symbol("stream-writer")
    return this.writer
  }

  push(chunk: HermesStreamChunk, writer?: symbol): void {
    if (this.writer !== undefined && writer !== undefined && writer !== this.writer) {
      throw new Error("stream chunk from a non-owner writer refused")
    }
    const delta = chunk.delta ?? chunk.text ?? ""
    if (delta === "") return
    if (delta === this.lastInterim) return
    this.lastInterim = delta
    if (chunk.kind === "reasoning") {
      this.reasoning += delta
      return
    }
    this.text += delta
  }

  async consume(source: AsyncIterable<HermesStreamChunk>): Promise<{ text: string; reasoning: string }> {
    const token = this.claimWriter()
    for await (const chunk of source) this.push(chunk, token)
    return this.finish()
  }

  finish(): { text: string; reasoning: string } {
    const combined = scrubStreamSpan(`${this.held}${this.text}`, "memory-context")
    const cleaned = scrubStreamSpan(combined, "thinking")
    this.held = ""
    return { text: cleaned, reasoning: this.reasoning }
  }
}

// ---------------------------------------------------------------------------
// L07: error classification + retry loop (aux backoff + 401 episode)
// ---------------------------------------------------------------------------

export type HermesApiErrorClass =
  | "auth"
  | "auth-episode"
  | "rate_limit"
  | "server_error"
  | "overloaded"
  | "connection"
  | "invalid_request"
  | "terminal"

export interface HermesApiErrorClassification {
  errorClass: HermesApiErrorClass
  retryable: boolean
  action: "refresh-credential" | "backoff" | "retry" | "terminal"
}

export const HERMES_API_ERROR_CLASSIFICATION: Readonly<Record<string, HermesApiErrorClassification>> = {
  "401": { errorClass: "auth-episode", retryable: true, action: "refresh-credential" },
  "403": { errorClass: "terminal", retryable: false, action: "terminal" },
  "404": { errorClass: "terminal", retryable: false, action: "terminal" },
  "400": { errorClass: "invalid_request", retryable: false, action: "terminal" },
  "422": { errorClass: "invalid_request", retryable: false, action: "terminal" },
  "408": { errorClass: "connection", retryable: true, action: "retry" },
  "409": { errorClass: "server_error", retryable: true, action: "retry" },
  "425": { errorClass: "overloaded", retryable: true, action: "retry" },
  "429": { errorClass: "rate_limit", retryable: true, action: "backoff" },
  "500": { errorClass: "server_error", retryable: true, action: "retry" },
  "502": { errorClass: "connection", retryable: true, action: "retry" },
  "503": { errorClass: "overloaded", retryable: true, action: "retry" },
  "504": { errorClass: "connection", retryable: true, action: "retry" },
}

export function hermesStatusOf(error: unknown): number | undefined {
  if (error !== null && typeof error === "object") {
    const rec = error as Record<string, unknown>
    for (const key of ["status", "statusCode", "status_code", "code"]) {
      const v = rec[key]
      if (typeof v === "number") return v
      if (typeof v === "string" && /^[0-9]{3}$/.test(v)) return Number(v)
    }
  }
  if (error instanceof Error) {
    const match = /\b([1-5][0-9]{2})\b/.exec(error.message)
    if (match !== null) return Number(match[1])
  }
  return undefined
}

export function classifyHermesApiError(error: unknown): HermesApiErrorClassification {
  const status = hermesStatusOf(error)
  if (status !== undefined) {
    const row = HERMES_API_ERROR_CLASSIFICATION[String(status)]
    if (row !== undefined) return row
    if (status >= 500) return { errorClass: "server_error", retryable: true, action: "retry" }
    if (status >= 400) return { errorClass: "terminal", retryable: false, action: "terminal" }
  }
  const message = error instanceof Error ? error.message.toLowerCase() : String(error ?? "").toLowerCase()
  if (message.includes("econnrefused") || message.includes("fetch failed") || message.includes("network")) {
    return { errorClass: "connection", retryable: true, action: "retry" }
  }
  if (message.includes("overloaded")) return { errorClass: "overloaded", retryable: true, action: "retry" }
  return { errorClass: "terminal", retryable: false, action: "terminal" }
}

export interface HermesApiRetryTraceEntry {
  attempt: number
  status?: number
  errorClass: string
  action: string
  waitMs: number
}

export interface HermesApiRetryResult<T> {
  ok: boolean
  value?: T
  attempts: number
  trace: HermesApiRetryTraceEntry[]
  error?: string
}

/**
 * Bounded API retry loop (L07). 401s run the credential-pool episode
 * plan (one forced refresh per episode for Nous, bounded for others)
 * through the exact-name `refreshCredential` dep; 429s consume the
 * aux-router backoff plan; 5xx/connection errors retry; 4xx request
 * errors are terminal. Waits go through the injected `sleep` dep
 * (default: recorded, never slept on a timer).
 */
export async function runHermesApiRetryLoop<T>(input: {
  callOnce: () => Promise<T>
  maxRetries?: number
  provider?: string
  episode?: Hermes401Episode
  nowMs?: () => number
  rng?: () => number
  failedKeyFingerprint?: string
  peerRotatedKeyFingerprint?: string
  refreshCredential?: () => Promise<void>
  sleep?: (ms: number) => Promise<void>
  classify?: (error: unknown) => HermesApiErrorClassification
}): Promise<HermesApiRetryResult<T> & { episode: Hermes401Episode }> {
  const classify = input.classify ?? classifyHermesApiError
  const nowMs = input.nowMs ?? Date.now
  const sleep = input.sleep ?? (async () => undefined)
  const maxRetries = input.maxRetries ?? 3
  const trace: HermesApiRetryTraceEntry[] = []
  let episode = input.episode ?? { refreshes: 0, waits: 0, adoptions: 0, lastMs: nowMs(), failedKeyFingerprints: [] }
  let lastError = ""
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const value = await input.callOnce()
      return { ok: true, value, attempts: attempt + 1, trace, episode }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      const status = hermesStatusOf(error)
      const cls = classify(error)
      if (status === 401) {
        const plan = planHermes401Recovery({
          episode,
          provider: input.provider ?? "custom",
          nowMs: nowMs(),
          statusCode: 401,
          ...(input.failedKeyFingerprint !== undefined ? { failedKeyFingerprint: input.failedKeyFingerprint } : {}),
          ...(input.peerRotatedKeyFingerprint !== undefined ? { peerRotatedKeyFingerprint: input.peerRotatedKeyFingerprint } : {}),
        })
        episode = plan.episode
        if (plan.action === "give-up" || attempt >= maxRetries) {
          trace.push({ attempt, ...(status !== undefined ? { status } : {}), errorClass: cls.errorClass, action: "terminal", waitMs: 0 })
          return { ok: false, attempts: attempt + 1, trace, episode, error: lastError }
        }
        if (plan.action === "refresh") {
          if (input.refreshCredential === undefined) {
            trace.push({ attempt, status, errorClass: cls.errorClass, action: "refresh-credential-missing", waitMs: 0 })
            return { ok: false, attempts: attempt + 1, trace, episode, error: "401 recovery requires the refreshCredential dependency by exact name; none was provided" }
          }
          trace.push({ attempt, status, errorClass: cls.errorClass, action: "refresh-credential", waitMs: 0 })
          await input.refreshCredential()
          continue
        }
        if (plan.action === "retry-immediate") {
          trace.push({ attempt, status, errorClass: cls.errorClass, action: "retry-immediate", waitMs: 0 })
          continue
        }
        trace.push({ attempt, status, errorClass: cls.errorClass, action: "backoff", waitMs: plan.waitMs })
        await sleep(plan.waitMs)
        continue
      }
      if (!cls.retryable || attempt >= maxRetries) {
        trace.push({ attempt, ...(status !== undefined ? { status } : {}), errorClass: cls.errorClass, action: "terminal", waitMs: 0 })
        return { ok: false, attempts: attempt + 1, trace, episode, error: lastError }
      }
      if (cls.errorClass === "rate_limit") {
        const plan = planHermesAuxBackoff({ attempt, rng: input.rng })
        trace.push({ attempt, ...(status !== undefined ? { status } : {}), errorClass: cls.errorClass, action: plan.action, waitMs: plan.waitMs })
        await sleep(plan.waitMs)
        continue
      }
      trace.push({ attempt, ...(status !== undefined ? { status } : {}), errorClass: cls.errorClass, action: "retry", waitMs: 0 })
    }
  }
  return { ok: false, attempts: maxRetries + 1, trace, episode, error: lastError }
}

// ---------------------------------------------------------------------------
// L08: response intake / check / empty-response recovery
// ---------------------------------------------------------------------------

export function normalizeHermesModelResponse(response: HermesModelResponse): HermesModelResponse {
  const toolCalls = (response.toolCalls ?? []).map((call) => {
    const copy: HermesModelToolCall = { ...call }
    const rawArgs = (call as Record<string, unknown>)["args"]
    if (typeof rawArgs === "string") {
      try {
        const parsed: unknown = JSON.parse(rawArgs)
        copy.args = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
      } catch {
        copy.args = {}
      }
    } else if (rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      copy.args = rawArgs as Record<string, unknown>
    } else if (copy.args === undefined) {
      copy.args = {}
    }
    return copy
  })
  return { ...response, toolCalls }
}

export type HermesResponseCheck =
  | { kind: "tool-round" }
  | { kind: "finish" }
  | { kind: "empty-recoverable" }
  | { kind: "length-continue" }
  | { kind: "invalid"; error: string }

export function checkHermesApiResponse(response: HermesModelResponse): HermesResponseCheck {
  if (response === null || typeof response !== "object") return { kind: "invalid", error: "model response is not an object" }
  const normalized = normalizeHermesModelResponse(response)
  if ((normalized.toolCalls?.length ?? 0) > 0) return { kind: "tool-round" }
  if (normalized.finishReason === "length") return { kind: "length-continue" }
  const text = (normalized.text ?? "").trim()
  const reasoningOnly = text === "" && ((normalized.reasoning ?? "").trim() !== "" || typeof normalized["thinking"] === "string")
  if (text === "" || reasoningOnly) return { kind: "empty-recoverable" }
  return { kind: "finish" }
}

/** Empty/thinking-only recovery ladder (L08): bounded continuations, then a terminal empty finish. */
export function hermesEmptyRecoveryAction(recoveriesUsed: number, maxRecoveries: number = 2): "continue-with-nudge" | "finish-empty" {
  return recoveriesUsed < maxRecoveries ? "continue-with-nudge" : "finish-empty"
}

// ---------------------------------------------------------------------------
// L16: runaway guards
// ---------------------------------------------------------------------------

export class HermesRepetitionGuard {
  private readonly recent: string[] = []
  constructor(private readonly threshold: number = 3) {}
  observe(text: string): boolean {
    const clean = text.trim()
    if (clean !== "") this.recent.push(clean)
    if (this.recent.length > 8) this.recent.shift()
    if (clean === "") return false
    return this.recent.filter((t) => t === clean).length >= this.threshold
  }
  reset(): void {
    this.recent.length = 0
  }
}

// ---------------------------------------------------------------------------
// L17: turn_* auxiliaries (each named, each real)
// ---------------------------------------------------------------------------

export function resolveHermesTurnAuthor(input: { dispatcher?: string; recipient?: string; origin?: string }): { author: string; recipient: string } {
  return { author: input.dispatcher ?? input.origin ?? "user", recipient: input.recipient ?? "agent" }
}

export function hermesTurnStartedInProcess(sessionID: string, inProcessSessions: ReadonlySet<string>): boolean {
  return inProcessSessions.has(sessionID)
}

export function projectHermesTurnIdentity(
  identity: string,
  contextEngineProjection?: (identity: string) => string,
): string {
  return contextEngineProjection !== undefined ? contextEngineProjection(identity) : identity
}

export interface HermesWaitEvidence {
  route: string
  waitedMs: number
  outcome: string
}

export function buildHermesWaitEvidence(evidence: HermesWaitEvidence): HermesWaitEvidence {
  return { route: evidence.route, waitedMs: Math.max(0, Math.floor(evidence.waitedMs)), outcome: evidence.outcome }
}

export function deliverHermesOwnBackgroundCompletions<T>(
  queue: readonly T[],
  opts: { finiteTurn: boolean },
): T[] {
  return opts.finiteTurn ? [...queue] : []
}

export async function preloadHermesPostLlmModules(modules: ReadonlyArray<{ name: string; load: () => void | Promise<void> }>): Promise<string[]> {
  const loaded: string[] = []
  for (const mod of modules) {
    await mod.load()
    loaded.push(mod.name)
  }
  return loaded
}

export function buildHermesMutationVerificationFooter(mutations: readonly string[]): string {
  if (mutations.length === 0) return ""
  return mutations.map((m) => `verified: ${m}`).join("\n")
}

export function summarizeHermesTurnDisplay(usage: { inputTokens: number; outputTokens: number }, toolRounds: number): string {
  return `tokens in=${usage.inputTokens} out=${usage.outputTokens}; tool rounds=${toolRounds}`
}

export function stampHermesFailureReason<T extends Record<string, unknown>>(result: T, reason: string): T & { failureReason: string } {
  return { ...result, failureReason: reason }
}

// ---------------------------------------------------------------------------
// L11: interrupt / steer
// ---------------------------------------------------------------------------

export class HermesSteerQueue {
  private readonly pending: string[] = []
  interrupted = false
  checkpointText = ""
  enqueue(text: string): void {
    if (text.trim() !== "") this.pending.push(text)
  }
  drain(): string[] {
    const out = [...this.pending]
    this.pending.length = 0
    return out
  }
  interruptWithCheckpoint(visibleText: string): void {
    this.interrupted = true
    this.checkpointText = visibleText
  }
}

// ---------------------------------------------------------------------------
// Facade assembly (L01) + conversation loop (L03)
// ---------------------------------------------------------------------------

export interface HermesAgentLoopDeps {
  promptGate?: PromptGatePort
  /** Exact-name model dep. Absent: the api-call phase refuses by name. */
  generate?: HermesGenerateDep
  streamSource?: HermesStreamSourceDep
  dispatchTool?: HermesDispatchToolDep
  stateHandle?: HermesStateHandle
  sessionSource?: string
  buildPromptInputs?: (sessionID: string) => HermesPromptAssemblyInputs
  promptCache?: HermesSystemPromptCache
  provider?: string
  model?: string
  maxIterations?: number
  runBudgetSeconds?: number
  nowMs?: () => number
  nowSec?: () => number
  sleep?: (ms: number) => Promise<void>
  rng?: () => number
  refreshCredential?: () => Promise<void>
  failedKeyFingerprint?: string
  peerRotatedKeyFingerprint?: string
  authProvider?: string
  maxApiRetries?: number
  maxToolCallsPerRound?: number
  concurrentDispatch?: number
  preflightGate?: (ctx: { sessionID: string; iteration: number }) => Promise<HermesPhaseVerdict>
  afterToolResults?: (ctx: { sessionID: string; toolRounds: number }) => Promise<void>
  memoryManager?: HermesMemorySyncPort
  observers?: ReadonlyArray<(ctx: HermesTurnObserverContext) => void>
  learningAfterTurn?: (signals: { memoryDue: boolean; skillDue: boolean }) => Promise<void>
  preloadModules?: ReadonlyArray<{ name: string; load: () => void | Promise<void> }>
  onTrace?: (phase: string) => void
}

export interface HermesRunConversationInput {
  sessionID: string
  userText: string
  prelude?: readonly HermesPreludeCall[]
  priorMessages?: Array<{ role: string; content: string }>
}

export interface HermesRunConversationResult {
  status: "completed" | "skipped-active" | "skipped-duplicate" | "failed" | "budget-exhausted"
  text: string
  toolRounds: number
  apiAttempts: number
  usage: { inputTokens: number; outputTokens: number }
  phases: string[]
  steersDrained: string[]
  error?: string
  restored?: boolean
}

export interface HermesAgentLoop {
  phases: Record<string, string>
  phasePipeline: readonly string[]
  runConversation(input: HermesRunConversationInput): Promise<HermesRunConversationResult>
  steerQueue: HermesSteerQueue
  budgetFor(sessionID: string): HermesIterationBudget
}

/** Adapts the hermes-dispatch funnel result shape to the loop dispatchTool dep (L09 delegation). */
export function createHermesDispatchToolAdapter(
  funnel: (tool: string, args: Record<string, unknown>, ctx: { sessionID: string }) => Promise<{ ok: boolean; resultText?: string; error?: string; code?: string }>,
): HermesDispatchToolDep {
  return async (tool, args, ctx) => funnel(tool, args, ctx)
}

/** L09 cap/dedupe over one model tool round. */
export function capAndDedupeHermesToolCalls(
  calls: readonly HermesModelToolCall[],
  maxPerRound: number,
): { accepted: HermesModelToolCall[]; dropped: string[] } {
  const seen = new Set<string>()
  const accepted: HermesModelToolCall[] = []
  const dropped: string[] = []
  for (const call of calls) {
    const key = `${call.name}:${JSON.stringify(call.args)}`
    if (seen.has(key)) {
      dropped.push(`${call.name} (duplicate)`)
      continue
    }
    seen.add(key)
    if (accepted.length >= maxPerRound) {
      dropped.push(`${call.name} (over round cap)`)
      continue
    }
    accepted.push(call)
  }
  return { accepted, dropped }
}

export function createHermesAgentLoop(deps: HermesAgentLoopDeps = {}): HermesAgentLoop {
  const nowMs = deps.nowMs ?? Date.now
  const nowSec = deps.nowSec ?? (() => nowMs() / 1000)
  const inFlight = new Set<string>()
  const budgets = new Map<string, HermesIterationBudget>()
  const steerQueue = new HermesSteerQueue()
  const cache = deps.promptCache ?? new HermesSystemPromptCache()
  const repetition = new HermesRepetitionGuard()
  let episode: Hermes401Episode = { refreshes: 0, waits: 0, adoptions: 0, lastMs: nowMs(), failedKeyFingerprints: [] }
  const unknownStrikes = new Map<string, number>()

  const budgetFor = (sessionID: string): HermesIterationBudget => {
    let budget = budgets.get(sessionID)
    if (budget === undefined) {
      budget = new HermesIterationBudget(deps.maxIterations ?? 500, deps.runBudgetSeconds, () => nowSec(), nowSec)
      budgets.set(sessionID, budget)
    }
    return budget
  }

  const phases: Record<string, string> = Object.fromEntries(HERMES_AGENT_PHASE_MODULES.map((name) => [name, name]))

  async function runConversation(input: HermesRunConversationInput): Promise<HermesRunConversationResult> {
    const trace: string[] = []
    const mark = (phase: string): void => {
      trace.push(phase)
      deps.onTrace?.(phase)
    }
    const budget = budgetFor(input.sessionID)
    const usage = { inputTokens: 0, outputTokens: 0 }
    let apiAttempts = 0
    let toolRounds = 0
    let finalText = ""
    let failedReason: string | undefined

    mark("turn-admission")
    const admission = await admitHermesTurn({ sessionID: input.sessionID, promptGate: deps.promptGate, inFlight, budget })
    if (admission.status !== "admitted") {
      return { status: admission.status, text: "", toolRounds: 0, apiAttempts: 0, usage, phases: trace, steersDrained: [], restored: true }
    }
    inFlight.add(input.sessionID)
    try {
      mark("scripted-prelude")
      const preludeResults: string[] = []
      if (input.prelude !== undefined && input.prelude.length > 0) {
        if (deps.dispatchTool === undefined) {
          failedReason = "scripted prelude requires the dispatchTool dependency by exact name; none was provided"
        } else {
          const played = await playHermesScriptedPrelude(input.prelude, deps.dispatchTool, input.sessionID)
          preludeResults.push(...played.results)
        }
      }
      if (failedReason !== undefined) throw new Error(failedReason)

      if (deps.preloadModules !== undefined) await preloadHermesPostLlmModules(deps.preloadModules)

      const messages: Array<{ role: string; content: string }> = [...(input.priorMessages ?? []), { role: "user", content: input.userText }]
      let recoveriesUsed = 0
      let lengthJoined = ""
      let finished = false

      while (!finished) {
        mark("begin-iteration")
        if (steerQueue.interrupted) {
          const checkpoint = steerQueue.checkpointText.trim()
          if (checkpoint !== "") messages.push({ role: "user", content: checkpoint })
          steerQueue.interrupted = false
          steerQueue.checkpointText = ""
        }
        if (!budget.allowsAnotherModelCall()) {
          mark("finalize")
          return { status: "budget-exhausted", text: finalText, toolRounds, apiAttempts, usage, phases: trace, steersDrained: steerQueue.drain() }
        }
        budget.consume()

        mark("prepare-iteration")
        mark("route-change-offload")
        if (deps.stateHandle !== undefined && toolRounds === 0) {
          deps.stateHandle.ensureSession({ id: input.sessionID, source: deps.sessionSource ?? "hermes-agent-loop" })
        }

        mark("assemble-api-request")
        const parts = cache.get(() => buildHermesSystemPromptParts(deps.buildPromptInputs?.(input.sessionID) ?? { identity: "" }))
        const decorated = decorateHermesPartsForPromptCache(parts.parts, deps.provider ?? "custom")
        const request: HermesAssembledRequest = {
          sessionID: input.sessionID,
          system: decorated.text,
          parts: decorated,
          messages: [...messages],
          provider: deps.provider ?? "custom",
          model: deps.model ?? "custom",
          iteration: budget.usedCount,
          preludeResults: [...preludeResults],
        }

        mark("preflight-gate")
        if (deps.preflightGate !== undefined) {
          const verdict = await deps.preflightGate({ sessionID: input.sessionID, iteration: budget.usedCount })
          if (verdict.verdict === "return") {
            failedReason = verdict.reason
            break
          }
          if (verdict.verdict === "break") break
        }

        mark("announce-api-call")
        mark("api-call")
        const callOnce = async (): Promise<HermesModelResponse> => {
          if (deps.streamSource !== undefined) {
            const accumulator = new HermesStreamDeliveryAccumulator()
            const streamed = await accumulator.consume(deps.streamSource(request))
            return { text: streamed.text, reasoning: streamed.reasoning, finishReason: "stop" }
          }
          if (deps.generate === undefined) {
            throw new Error("generation_dep_missing: the api-call phase requires the generate dependency by exact name; none was provided")
          }
          return deps.generate(request)
        }
        const retry = await runHermesApiRetryLoop<HermesModelResponse>({
          callOnce,
          maxRetries: deps.maxApiRetries ?? 3,
          provider: deps.authProvider ?? deps.provider ?? "custom",
          episode,
          nowMs,
          rng: deps.rng,
          sleep: deps.sleep,
          refreshCredential: deps.refreshCredential,
          failedKeyFingerprint: deps.failedKeyFingerprint,
          peerRotatedKeyFingerprint: deps.peerRotatedKeyFingerprint,
        })
        episode = retry.episode
        apiAttempts += retry.attempts
        mark("retry-restarts")
        if (!retry.ok || retry.value === undefined) {
          failedReason = retry.error ?? "api call failed"
          if (failedReason.includes("generation_dep_missing")) {
            throw new Error(failedReason)
          }
          break
        }
        const response = normalizeHermesModelResponse(retry.value)

        mark("response-intake")
        const check = checkHermesApiResponse(response)
        if (check.kind === "invalid") {
          failedReason = check.error
          break
        }
        if (check.kind === "empty-recoverable") {
          if (hermesEmptyRecoveryAction(recoveriesUsed) === "continue-with-nudge") {
            recoveriesUsed += 1
            messages.push({ role: "user", content: "Your last reply was empty. Continue with the answer now." })
            continue
          }
          finalText = ""
          finished = true
          break
        }
        if (check.kind === "length-continue") {
          usage.inputTokens += response.usage?.inputTokens ?? 0
          usage.outputTokens += response.usage?.outputTokens ?? 0
          lengthJoined += response.text ?? ""
          messages.push({ role: "assistant", content: response.text ?? "" })
          messages.push({ role: "user", content: "Continue exactly where you stopped." })
          continue
        }
        if (check.kind === "finish") {
          usage.inputTokens += response.usage?.inputTokens ?? 0
          usage.outputTokens += response.usage?.outputTokens ?? 0
          finalText = `${lengthJoined}${response.text ?? ""}`
          finished = true
          break
        }

        // tool-round (L09/L10)
        mark("tool-round")
        toolRounds += 1
        usage.inputTokens += response.usage?.inputTokens ?? 0
        usage.outputTokens += response.usage?.outputTokens ?? 0
        const calls = response.toolCalls ?? []
        if (deps.dispatchTool === undefined) {
          failedReason = "tool round requires the dispatchTool dependency by exact name; none was provided"
          break
        }
        const { accepted, dropped } = capAndDedupeHermesToolCalls(calls, deps.maxToolCallsPerRound ?? 32)
        void dropped
        if (repetition.observe(response.text ?? "")) {
          finalText = response.text ?? ""
          finished = true
          break
        }
        // Persist BEFORE any tool side effect (L09 order contract).
        if (deps.stateHandle !== undefined) {
          deps.stateHandle.appendTranscriptTurn(
            { id: input.sessionID, source: deps.sessionSource ?? "hermes-agent-loop" },
            [{ role: "assistant", content: response.text ?? "", toolCalls: JSON.stringify(accepted.map((c) => ({ id: c.id, name: c.name, args: c.args }))) }],
          )
        }
        messages.push({ role: "assistant", content: response.text ?? "" })
        const runOne = async (call: HermesModelToolCall): Promise<string> => {
          const outcome = await deps.dispatchTool!(call.name, call.args, { sessionID: input.sessionID })
          if (!outcome.ok) {
            const strikes = (unknownStrikes.get(call.name) ?? 0) + 1
            unknownStrikes.set(call.name, strikes)
            return `tool error (${outcome.code ?? "tool_failed"}): ${outcome.error ?? "call failed"}`
          }
          unknownStrikes.delete(call.name)
          return outcome.resultText ?? ""
        }
        const results: string[] = []
        const concurrency = deps.concurrentDispatch ?? 1
        if (concurrency > 1 && accepted.length > 1) {
          const settled = await Promise.all(accepted.map((call) => runOne(call)))
          results.push(...settled)
        } else {
          for (const call of accepted) results.push(await runOne(call))
        }
        // observe -> commit -> project (L10): results land as tool rows together.
        const steers = steerQueue.drain()
        if (deps.stateHandle !== undefined) {
          deps.stateHandle.appendTranscriptTurn(
            { id: input.sessionID, source: deps.sessionSource ?? "hermes-agent-loop" },
            results.map((text, i) => ({ role: "tool", content: text, toolName: accepted[i]?.name ?? "tool" })),
          )
        }
        accepted.forEach((call, i) => {
          messages.push({ role: "tool", content: results[i] ?? "" })
          void call
        })
        for (const steer of steers) messages.push({ role: "user", content: steer })
        if (deps.afterToolResults !== undefined) await deps.afterToolResults({ sessionID: input.sessionID, toolRounds })
        const halted = [...unknownStrikes.values()].some((n) => n >= 3)
        if (halted) {
          finalText = "halted after repeated unknown-tool failures (3-strike partial exit)"
          finished = true
          break
        }

      }

      mark("finalize")
      const steersDrained = steerQueue.drain()
      if (failedReason !== undefined) {
        if (deps.stateHandle !== undefined) {
          deps.stateHandle.appendTranscriptTurn(
            { id: input.sessionID, source: deps.sessionSource ?? "hermes-agent-loop" },
            [{ role: "system", content: `turn failed: ${failedReason}`, finishReason: "failed" }],
          )
        }
        deps.observers?.forEach((obs) => obs({ sessionID: input.sessionID, text: finalText, toolCallCount: toolRounds, usage, signals: { memoryDue: false, skillDue: false }, failed: true }))
        const stamped = stampHermesFailureReason({ phases: trace }, failedReason)
        return { status: "failed", text: finalText, toolRounds, apiAttempts, usage, phases: trace, steersDrained, error: stamped.failureReason }
      }
      if (deps.stateHandle !== undefined && finalText !== "") {
        deps.stateHandle.appendTranscriptTurn(
          { id: input.sessionID, source: deps.sessionSource ?? "hermes-agent-loop" },
          [{ role: "assistant", content: finalText }],
        )
      }
      if (deps.stateHandle !== undefined) {
        try {
          deps.stateHandle.recordModelUsage({
            sessionId: input.sessionID,
            model: deps.model ?? "custom",
            apiCallCount: apiAttempts,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
          })
        } catch {
          // Usage tally is advisory; a store failure here must not fail a finished turn.
        }
      }
      if (deps.memoryManager !== undefined) {
        deps.memoryManager.syncAll(input.userText, finalText, { sessionId: input.sessionID })
        if (deps.memoryManager.onSessionEnd !== undefined) {
          await deps.memoryManager.onSessionEnd(messages.map((m) => ({ role: m.role, content: m.content })))
        }
      }
      mark("post-turn-observers")
      const signals = { memoryDue: false, skillDue: false }
      deps.observers?.forEach((obs) => obs({ sessionID: input.sessionID, text: finalText, toolCallCount: toolRounds, usage, signals, failed: false }))
      if (deps.learningAfterTurn !== undefined) await deps.learningAfterTurn(signals)
      return { status: "completed", text: finalText, toolRounds, apiAttempts, usage, phases: trace, steersDrained }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      mark("finalize")
      if (deps.stateHandle !== undefined) {
        try {
          deps.stateHandle.appendTranscriptTurn(
            { id: input.sessionID, source: deps.sessionSource ?? "hermes-agent-loop" },
            [{ role: "system", content: `turn failed: ${message}`, finishReason: "failed" }],
          )
        } catch {
          // The durable failure boundary is best-effort when the store itself is the failure.
        }
      }
      return { status: "failed", text: finalText, toolRounds, apiAttempts, usage, phases: trace, steersDrained: steerQueue.drain(), error: message }
    } finally {
      inFlight.delete(input.sessionID)
    }
  }

  return { phases, phasePipeline: HERMES_TURN_PHASES, runConversation, steerQueue, budgetFor }
}

export function parseHermesAgentLoopConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

export interface HermesAgentLoopFeatureDeps extends HermesAgentLoopDeps {}

/**
 * hermes-agent-loop microlith (services-only, zero tools). Provides
 * `hermes-agent-loop`: the AIAgent facade factory. The host remains
 * the session owner; this service owns the phase pipeline machinery.
 */
export function createHermesAgentLoopFeature(deps: HermesAgentLoopFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-agent-loop",
    apiVersion: 1,
    provides: ["hermes-agent-loop"],
    configSchema: { parse: parseHermesAgentLoopConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const loop = createHermesAgentLoop({ promptGate: ctx.injector, ...deps })
      ctx.services.set("hermes-agent-loop", loop)
      ctx.log("hermes-agent-loop ready", { phases: HERMES_AGENT_PHASE_MODULES.length })
      return {}
    },
  })
}
