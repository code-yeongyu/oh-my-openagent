// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/auxiliary_*.py (24 files
// distilled into resolution, ladder, health, and managed-local rows
// S2-X01..X12 in .omo/plans/omo-opencode-port/research/hermes/
// 02-providers-auth.md section 5; the 8135-line router docstring chain
// is the auto-chain source). No Hermes code copied.
//
// Service only, no live calls: every probe and every attempt runs
// through injected deps, no timers run in-process (backoff is a
// computed plan the caller may honor), and keys are never borrowed
// across providers (X07 origin scoping is structural: a route carries
// its own credential ref or none).

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { getHermesProviderProfile } from "./hermes-provider-profiles.ts"

/** Task classes routed by the auxiliary router. The set is extensible: unknown classes resolve with the generic auto chain. */
export const HERMES_AUX_TASKS = [
  "vision",
  "title",
  "summary",
  "compression",
  "transcription",
  "tts",
  "image",
  "web_search",
  "browser",
  "delegation",
  "approval",
  "curator",
  "memory",
  "structured_output",
] as const

export type HermesAuxTask = (typeof HERMES_AUX_TASKS)[number] | (string & {})

export interface HermesAuxRouteUnit {
  profileId: string
  model?: string
  baseUrl?: string
  /** Credential ref owned by this route (never a value, never inherited from a pinned-away base). */
  credentialRef?: string
  apiMode?: string
}

export interface HermesAuxTaskConfig {
  provider?: string
  model?: string
  base_url?: string
  baseUrl?: string
  api_key_env?: string
  key_env?: string
  credentialRef?: string
  api_mode?: string
  inherit_from?: string
  fallback_chain?: readonly HermesAuxRouteUnit[]
  timeout?: number
  extra_body?: Record<string, unknown>
  reasoning_effort?: string
}

export interface HermesAuxConfig {
  auxiliary?: Record<string, HermesAuxTaskConfig>
  /** Declared main route (the running model's provider/model). */
  main?: HermesAuxRouteUnit
}

export interface HermesAuxResolution {
  task: HermesAuxTask
  /** Pinned task route when the task config names a non-auto provider/model/base_url. */
  pinned?: HermesAuxRouteUnit
  /** Non-route policy inherited through inherit_from (timeout/extra_body/reasoning only). */
  policy: { timeout?: number; extraBody?: Record<string, unknown>; reasoningEffort?: string }
  /** Ordered fallback candidates after the pinned/main route. */
  candidates: HermesAuxRouteUnit[]
  managedLocal?: { kind: "llamacpp" | "ollama"; available: boolean; baseUrl?: string; credentialRef: string }
}

const PROFILE_ALIASES_TO_CUSTOM = new Set(["ollama", "vllm", "llamacpp", "llama.cpp", "local"])

function normalizeProviderId(provider: string): string {
  const lower = provider.trim().toLowerCase()
  if (PROFILE_ALIASES_TO_CUSTOM.has(lower)) return "custom"
  return getHermesProviderProfile(lower)?.id ?? lower
}

function isAuto(value: string | undefined): boolean {
  return value === undefined || value === "" || value.toLowerCase() === "auto"
}

function routeFromTaskConfig(taskConfig: HermesAuxTaskConfig): HermesAuxRouteUnit | undefined {
  const pinned = !isAuto(taskConfig.provider) || !isAuto(taskConfig.model) || (taskConfig.base_url ?? taskConfig.baseUrl) !== undefined
  if (!pinned) return undefined
  const keyEnv = taskConfig.key_env ?? taskConfig.api_key_env
  const route: HermesAuxRouteUnit = {
    profileId: normalizeProviderId(taskConfig.provider ?? "custom"),
  }
  if (taskConfig.model !== undefined && !isAuto(taskConfig.model)) route.model = taskConfig.model
  const baseUrl = taskConfig.base_url ?? taskConfig.baseUrl
  if (baseUrl !== undefined) route.baseUrl = baseUrl
  if (taskConfig.credentialRef !== undefined) route.credentialRef = taskConfig.credentialRef
  else if (keyEnv !== undefined && keyEnv !== "") route.credentialRef = `env:${keyEnv}`
  if (taskConfig.api_mode !== undefined) route.apiMode = taskConfig.api_mode
  return route
}

function policyOf(taskConfig: HermesAuxTaskConfig | undefined): HermesAuxResolution["policy"] {
  if (taskConfig === undefined) return {}
  const policy: HermesAuxResolution["policy"] = {}
  if (typeof taskConfig.timeout === "number") policy.timeout = taskConfig.timeout
  if (taskConfig.extra_body !== undefined) policy.extraBody = { ...taskConfig.extra_body }
  if (taskConfig.reasoning_effort !== undefined) policy.reasoningEffort = taskConfig.reasoning_effort
  return policy
}

export interface HermesAuxResolveDeps {
  /** Capability probe for the vision auto chain (main route kept only when vision-capable). */
  supportsVision?: (route: HermesAuxRouteUnit) => boolean
}

/**
 * Task-class -> route resolution (S2-X01/X11 distilled). A pinned task
 * route takes the whole route unit and never inherits the base route's
 * key; inherit_from inherits non-route policy only. Auto chains follow
 * the Hermes router facts: text = main -> openrouter -> nous ->
 * custom -> native anthropic -> direct API-key providers; vision =
 * main (only when vision-capable) -> openrouter -> nous -> ...
 */
export function resolveHermesAuxTask(task: HermesAuxTask, config: HermesAuxConfig, deps: HermesAuxResolveDeps = {}): HermesAuxResolution {
  const taskConfig = config.auxiliary?.[task]
  const pinned = taskConfig !== undefined ? routeFromTaskConfig(taskConfig) : undefined
  let policy = policyOf(taskConfig)
  if (taskConfig?.inherit_from !== undefined) {
    const inherited = config.auxiliary?.[taskConfig.inherit_from]
    policy = { ...policyOf(inherited), ...policy }
  }
  const chainFromTask = taskConfig?.fallback_chain ?? []
  const main = config.main
  const candidates: HermesAuxRouteUnit[] = []
  const push = (route: HermesAuxRouteUnit | undefined): void => {
    if (route === undefined) return
    const key = `${route.profileId}|${route.model ?? ""}|${route.baseUrl ?? ""}`
    if (candidates.some((existing) => `${existing.profileId}|${existing.model ?? ""}|${existing.baseUrl ?? ""}` === key)) return
    candidates.push(route)
  }
  if (pinned === undefined && main !== undefined) {
    const visionTask = task === "vision"
    const keepMain = !visionTask || deps.supportsVision === undefined || deps.supportsVision(main)
    if (keepMain) push({ ...main })
  }
  for (const route of chainFromTask) push({ ...route, profileId: normalizeProviderId(route.profileId) })
  for (const autoId of ["openrouter", "nous", "custom", "anthropic"]) {
    if (pinned?.profileId !== autoId && !candidates.some((existing) => existing.profileId === autoId)) push({ profileId: autoId })
  }
  const result: HermesAuxResolution = {
    task,
    ...(pinned !== undefined ? { pinned } : {}),
    policy,
    candidates,
  }
  return result
}

// ---------------------------------------------------------------------------
// Managed local runtimes (S2-X08)
// ---------------------------------------------------------------------------

export interface HermesLocalProbe {
  /** Injected probe: reports whether a local server answers at the URL and (optionally) its model list. */
  probe: (url: string) => Promise<{ available: boolean; models?: readonly string[] }> | { available: boolean; models?: readonly string[] }
}

/**
 * Managed-local detection (S2-X08): a bare llamacpp/ollama alias with
 * no base URL resolves through the injected probe only. When the
 * local server is not serving, the answer is honestly unavailable --
 * never cloud discovery. The serving placeholder credential ref is
 * the literal marker `none-local` (a ref-shaped sentinel, not a secret).
 */
export async function detectHermesManagedLocal(
  alias: string,
  deps: HermesLocalProbe & { baseUrl?: string; llamacppUrl?: string; ollamaUrl?: string },
): Promise<{ kind: "llamacpp" | "ollama"; available: boolean; baseUrl?: string; credentialRef: string }> {
  const normalized = alias.toLowerCase()
  const kind: "llamacpp" | "ollama" = normalized.includes("ollama") ? "ollama" : "llamacpp"
  const url =
    deps.baseUrl ??
    (kind === "ollama" ? deps.ollamaUrl ?? "http://127.0.0.1:11434/v1" : deps.llamacppUrl ?? "http://127.0.0.1:8080/v1")
  const probed = await deps.probe(url)
  if (!probed.available) return { kind, available: false, credentialRef: "none-local" }
  return { kind, available: true, baseUrl: url, credentialRef: "none-local" }
}

// ---------------------------------------------------------------------------
// Health, backoff, rotation, recovery ladder (S2-X02..X06/X09/X10)
// ---------------------------------------------------------------------------

export type HermesAuxErrorClass =
  | "rate_limit"
  | "connection"
  | "invalid_response"
  | "overloaded"
  | "server_error"
  | "billing"
  | "dead_credential"
  | "parameter_rejected"
  | "stream_failed_before_first_chunk"
  | "unknown"

export interface HermesAuxHealthEntry {
  key: string
  quarantinedUntilMs?: number
  lastErrorClass?: HermesAuxErrorClass
  consecutiveFailures: number
}

/** Health key (S2-X02): (profile home, provider-or-custom-endpoint, normalized model). */
export function hermesAuxHealthKey(route: HermesAuxRouteUnit, profileHome = "default"): string {
  const endpoint = route.baseUrl ?? route.profileId
  return `${profileHome}|${endpoint}|${(route.model ?? "").toLowerCase()}`
}

const TRANSIENT_QUARANTINE_MS = 60_000
const LONG_QUARANTINE_MS = 3_600_000

export interface HermesAuxBackoffPlan {
  action: "retry-same" | "rotate" | "fallback" | "give-up"
  waitMs: number
  reason: string
}

/**
 * Rate-limit backoff plan (S2-X04): same-credential retry exactly
 * once, jittered exponential 1s base / 4s cap; a provider-declared
 * cooldown (Retry-After) is honored only up to 5s -- longer waits
 * rotate/fall back instead of parking an aux call. Pure; the caller
 * owns any waiting (no timers run here).
 */
export function planHermesAuxBackoff(input: {
  attempt: number
  retryAfterMs?: number
  rng?: () => number
}): HermesAuxBackoffPlan {
  const rng = input.rng ?? Math.random
  if (input.retryAfterMs !== undefined && Number.isFinite(input.retryAfterMs) && input.retryAfterMs > 5000) {
    return { action: "rotate", waitMs: 0, reason: "provider cooldown exceeds the 5s aux honor cap; rotate instead of parking" }
  }
  if (input.attempt >= 1) {
    return { action: "rotate", waitMs: 0, reason: "same-credential retry already used once" }
  }
  const base = Math.min(1000 * 2 ** input.attempt, 4000)
  const jittered = Math.round(base * (0.5 + rng() * 0.5))
  const honored = input.retryAfterMs !== undefined ? Math.min(input.retryAfterMs, jittered) : jittered
  return { action: "retry-same", waitMs: Math.max(0, honored), reason: "same-credential retry with jittered backoff" }
}

export interface HermesAuxAttemptResult<T = unknown> {
  ok: boolean
  value?: T
  errorClass?: HermesAuxErrorClass
  /** Name of a rejected parameter (temperature/max_tokens/response_format) for the repair rung. */
  rejectedParameter?: string
  status?: number
}

export interface HermesAuxRouterDeps {
  nowMs?: () => number
  rng?: () => number
  profileHome?: string
  /** Structural pool seam (hermes-credential-pool shape): rotation delegates here, keys never cross providers. */
  pool?: {
    select: (profileId: string, opts?: { model?: string }) => { ok: true; value: { id: string; accountRef: string } } | { ok: false }
    /** Refreshes the bound row for a profile; returns the new entry id when it rotated. */
    refreshBoundForProfile?: (profileId: string) => Promise<string | undefined>
  }
  supportsVision?: (route: HermesAuxRouteUnit) => boolean
  /** Fallback recovery hook: called when a candidate recovers after quarantine lifts. */
  onRecovered?: (route: HermesAuxRouteUnit) => void
}

export interface HermesAuxRouter {
  resolveTask(task: HermesAuxTask, config: HermesAuxConfig): HermesAuxResolution
  healthFor(route: HermesAuxRouteUnit): HermesAuxHealthEntry
  isQuarantined(route: HermesAuxRouteUnit): boolean
  recordOutcome(route: HermesAuxRouteUnit, outcome: { ok: boolean; errorClass?: HermesAuxErrorClass }): HermesAuxHealthEntry
  rotateKeyForRoute(route: HermesAuxRouteUnit): { ok: true; entryId: string; accountRef: string } | { ok: false; error: string }
  detectManagedLocal(alias: string, deps: HermesLocalProbe & { baseUrl?: string }): Promise<HermesAuxResolution["managedLocal"]>
  runWithFallback<T>(input: {
    task: HermesAuxTask
    config: HermesAuxConfig
    params?: Record<string, unknown>
    call: (attempt: { route: HermesAuxRouteUnit; params: Record<string, unknown>; attemptIndex: number }) => Promise<HermesAuxAttemptResult<T>>
  }): Promise<{ ok: true; value: T; route: HermesAuxRouteUnit; params: Record<string, unknown> } | { ok: false; error: string; attempts: number }>
}

export function createHermesAuxRouter(deps: HermesAuxRouterDeps = {}): HermesAuxRouter {
  const now = deps.nowMs ?? Date.now
  const rng = deps.rng ?? Math.random
  const profileHome = deps.profileHome ?? "default"
  const health = new Map<string, HermesAuxHealthEntry>()

  const entryFor = (route: HermesAuxRouteUnit): HermesAuxHealthEntry => {
    const key = hermesAuxHealthKey(route, profileHome)
    let entry = health.get(key)
    if (entry === undefined) {
      entry = { key, consecutiveFailures: 0 }
      health.set(key, entry)
    }
    return entry
  }

  const router: HermesAuxRouter = {
    resolveTask(task, config) {
      return resolveHermesAuxTask(task, config, deps.supportsVision !== undefined ? { supportsVision: deps.supportsVision } : {})
    },

    healthFor(route) {
      return { ...entryFor(route) }
    },

    isQuarantined(route) {
      const entry = entryFor(route)
      return entry.quarantinedUntilMs !== undefined && entry.quarantinedUntilMs > now()
    },

    recordOutcome(route, outcome) {
      const entry = entryFor(route)
      if (outcome.ok) {
        const wasQuarantined = entry.quarantinedUntilMs !== undefined
        entry.consecutiveFailures = 0
        entry.quarantinedUntilMs = undefined
        entry.lastErrorClass = undefined
        if (wasQuarantined) deps.onRecovered?.(route)
        return { ...entry }
      }
      entry.consecutiveFailures += 1
      entry.lastErrorClass = outcome.errorClass ?? "unknown"
      const transient =
        entry.lastErrorClass === "rate_limit" ||
        entry.lastErrorClass === "connection" ||
        entry.lastErrorClass === "invalid_response" ||
        entry.lastErrorClass === "overloaded" ||
        entry.lastErrorClass === "server_error"
      entry.quarantinedUntilMs = now() + (transient ? TRANSIENT_QUARANTINE_MS : LONG_QUARANTINE_MS)
      return { ...entry }
    },

    rotateKeyForRoute(route) {
      if (deps.pool === undefined) return { ok: false, error: "key rotation unavailable: no credential pool configured" }
      const picked = deps.pool.select(route.profileId, route.model !== undefined ? { model: route.model } : {})
      if (!picked.ok) return { ok: false, error: `key rotation unavailable: no pooled credential for ${route.profileId}` }
      return { ok: true, entryId: picked.value.id, accountRef: picked.value.accountRef }
    },

    async detectManagedLocal(alias, probeDeps) {
      return detectHermesManagedLocal(alias, probeDeps)
    },

    async runWithFallback<T>(input: { task: HermesAuxTask; config: HermesAuxConfig; params?: Record<string, unknown>; call: (attempt: { route: HermesAuxRouteUnit; params: Record<string, unknown>; attemptIndex: number }) => Promise<HermesAuxAttemptResult<T>> }): Promise<{ ok: true; value: T; route: HermesAuxRouteUnit; params: Record<string, unknown> } | { ok: false; error: string; attempts: number }> {
      const resolution = router.resolveTask(input.task, input.config)
      const routes: HermesAuxRouteUnit[] = []
      if (resolution.pinned !== undefined) routes.push(resolution.pinned)
      routes.push(...resolution.candidates)
      let params: Record<string, unknown> = { ...(input.params ?? {}) }
      let attempts = 0
      for (const route of routes) {
        if (router.isQuarantined(route)) continue
        // One attempt per call at the transport level (X-router fact); the ladder owns any retry.
        attempts += 1
        let result: HermesAuxAttemptResult
        try {
          result = await input.call({ route, params: { ...params }, attemptIndex: attempts - 1 })
        } catch {
          result = { ok: false, errorClass: "connection" }
        }
        if (result.ok && result.value !== undefined) {
          router.recordOutcome(route, { ok: true })
          return { ok: true, value: result.value as T, route, params }
        }
        router.recordOutcome(route, { ok: false, errorClass: result.errorClass })
        // Parameter-repair rung: a rejected parameter is dropped for later candidates.
        if (result.errorClass === "parameter_rejected" && result.rejectedParameter !== undefined && result.rejectedParameter !== "") {
          const repaired = { ...params }
          delete repaired[result.rejectedParameter]
          params = repaired
          continue
        }
        // Stream safety rung (X06): a stream that failed before its first chunk gets pool credential recovery.
        if (result.errorClass === "stream_failed_before_first_chunk" && deps.pool?.refreshBoundForProfile !== undefined) {
          await deps.pool.refreshBoundForProfile(route.profileId).catch(() => undefined)
        }
        const plan = planHermesAuxBackoff({ attempt: 0, rng })
        if (plan.action === "retry-same" && result.errorClass === "rate_limit") {
          attempts += 1
          let retry: HermesAuxAttemptResult
          try {
            retry = await input.call({ route, params: { ...params }, attemptIndex: attempts - 1 })
          } catch {
            retry = { ok: false, errorClass: "connection" }
          }
          if (retry.ok && retry.value !== undefined) {
            router.recordOutcome(route, { ok: true })
            return { ok: true, value: retry.value as T, route, params }
          }
          router.recordOutcome(route, { ok: false, errorClass: retry.errorClass })
          if (retry.errorClass === "parameter_rejected" && retry.rejectedParameter !== undefined && retry.rejectedParameter !== "") {
            const repaired = { ...params }
            delete repaired[retry.rejectedParameter]
            params = repaired
          }
        }
      }
      return { ok: false, error: "auxiliary router exhausted all candidates", attempts }
    },
  }

  return router
}

// ---------------------------------------------------------------------------
// Stream watchdog (X06): pure tick state machine
// Source behavior: `hermes-agent` agent/auxiliary_stream_watchdog.py
// (ChatStreamWatchdog, chat_stream_windows, consume_chat_stream).
// Deviation (documented): Hermes rearms a threading.Timer on an awake
// clock and shuts the socket from a stranger thread. This port is a
// pure tick machine: the caller (the daemon tick, via driveAuxWatchdogs)
// supplies the clock, no timers run in-process, and firing only flips
// verdict state; tearing down the stream stays the caller's job.
// ---------------------------------------------------------------------------

/** Default inter-chunk window in seconds (Hermes _AUX_STREAM_NO_PROGRESS_TIMEOUT_SECONDS). */
export const AUX_STREAM_NO_PROGRESS_TIMEOUT_SECONDS = 60

export interface StreamWatchdogInput {
  streamId?: string
  /** Inter-chunk (stall) window in seconds. */
  window: number
  /** Pre-first-token window in seconds; undefined leaves it to the request timeout. */
  firstTokenWindow?: number
  /** Start clock: epoch-ms number or a clock function. Defaults to Date.now. */
  nowMs?: number | (() => number)
}

export interface StreamWatchdog {
  progress(nowMs?: number): void
  finish(): void
  tick(nowMs: number): "ok" | "fire"
  readonly fired: boolean
  readonly sawProgress: boolean
  readonly finished: boolean
  readonly streamId: string | undefined
  timeoutMessage(nowMs?: number): string
  /** Test/inspection surface: the armed deadline in epoch ms, or undefined when disarmed. */
  deadlineMs(): number | undefined
}

const liveWatchdogs = new Set<StreamWatchdog>()

/** Every registered (unfinished) watchdog, for the daemon tick. */
export function registeredAuxWatchdogs(): readonly StreamWatchdog[] {
  return [...liveWatchdogs]
}

/**
 * Tick every live watchdog at `nowMs` (epoch ms). Returns the stream
 * ids (or "anonymous") whose verdict fired on this tick. Watchdogs the
 * caller finished are already unregistered; fired ones stay registered
 * until finish() so the daemon can tear the stream down exactly once.
 */
export function driveAuxWatchdogs(nowMs: number): string[] {
  const firedIds: string[] = []
  for (const watchdog of [...liveWatchdogs]) {
    const wasFired = watchdog.fired
    if (watchdog.tick(nowMs) === "fire" && !wasFired) firedIds.push(watchdog.streamId ?? "anonymous")
  }
  return firedIds
}

function formatSeconds(ms: number): string {
  return (ms / 1000).toFixed(1)
}

/**
 * No-progress watchdog as a pure tick machine. Rearm replaces the
 * pending deadline only when the new deadline is EARLIER (the first
 * token swaps the long first-token window for the short stall window);
 * ticking past the deadline fires once and stays fired; finish()
 * disarms. Windows are in SECONDS (Hermes units); clocks are epoch ms.
 */
export function createStreamWatchdog(input: StreamWatchdogInput): StreamWatchdog {
  const resolveNow = (): number =>
    typeof input.nowMs === "function" ? input.nowMs() : input.nowMs !== undefined ? input.nowMs : Date.now()
  const startedMs = resolveNow()
  let deadline: number | undefined =
    input.firstTokenWindow !== undefined ? startedMs + input.firstTokenWindow * 1000 : undefined
  let firedFlag = false
  let sawProgressFlag = false
  let finishedFlag = false

  const watchdog: StreamWatchdog = {
    streamId: input.streamId,
    get fired() {
      return firedFlag
    },
    get sawProgress() {
      return sawProgressFlag
    },
    get finished() {
      return finishedFlag
    },
    progress(nowMs?: number) {
      sawProgressFlag = true
      if (finishedFlag || firedFlag) return
      const at = nowMs ?? resolveNow()
      const candidate = at + input.window * 1000
      // Rearm only when the new deadline is earlier than the pending one.
      if (deadline === undefined || candidate < deadline) deadline = candidate
    },
    finish() {
      finishedFlag = true
      deadline = undefined
      liveWatchdogs.delete(watchdog)
    },
    tick(nowMs: number): "ok" | "fire" {
      if (finishedFlag) return "ok"
      if (firedFlag) return "fire"
      if (deadline !== undefined && nowMs >= deadline) {
        firedFlag = true
        return "fire"
      }
      return "ok"
    },
    timeoutMessage(nowMs?: number): string {
      const elapsed = (nowMs ?? resolveNow()) - startedMs
      if (!sawProgressFlag) {
        return `Auxiliary chat stream produced no output within ${formatSeconds((input.firstTokenWindow ?? 0) * 1000)}s (no-progress timeout, ${formatSeconds(elapsed)}s elapsed)`
      }
      return `Auxiliary chat stream stalled: no new output for ${formatSeconds(input.window * 1000)}s (${formatSeconds(elapsed)}s elapsed, timed out)`
    },
    deadlineMs() {
      return deadline
    },
  }
  liveWatchdogs.add(watchdog)
  return watchdog
}

function isLocalLikeUrl(baseUrl: string | null | undefined): boolean {
  if (baseUrl === null || baseUrl === undefined || baseUrl === "") return false
  let host = ""
  try {
    host = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return false
  }
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".localhost")
  )
}

export interface ChatStreamWindowKwargs {
  timeout?: number
  model?: string
  /** Task config override (auxiliary.<task>.no_progress_timeout), seconds. */
  noProgressTimeout?: number
  /** Cloud stale patience for the routed provider, seconds (injected; see deviation note in header). */
  staleTimeoutSeconds?: number
  provider?: string
}

/**
 * (inter-chunk window, first-token window) in seconds for a streamed
 * chat-completions attempt. Local servers keep silent prefill on the
 * request timeout (first = undefined). Both windows cap at the
 * request timeout when one is set.
 */
export function chatStreamWindows(
  baseUrl: string | null | undefined,
  kwargs: ChatStreamWindowKwargs = {},
  task?: string,
): { window: number; firstTokenWindow: number | undefined } {
  void task
  const configured = kwargs.noProgressTimeout
  let window =
    configured !== undefined && Number.isFinite(configured) && configured > 0
      ? configured
      : AUX_STREAM_NO_PROGRESS_TIMEOUT_SECONDS
  const providerLower = (kwargs.provider ?? "").toLowerCase()
  const localLike =
    isLocalLikeUrl(baseUrl) ||
    providerLower === "custom" ||
    providerLower === "ollama" ||
    providerLower === "llamacpp" ||
    providerLower === "llama.cpp" ||
    providerLower === "local"
  let firstTokenWindow: number | undefined
  if (!localLike) {
    const stale = kwargs.staleTimeoutSeconds
    firstTokenWindow = Math.max(window, stale !== undefined && Number.isFinite(stale) && stale > 0 ? stale : window)
  }
  const timeout = kwargs.timeout
  if (timeout !== undefined && Number.isFinite(timeout) && timeout > 0) {
    window = Math.min(window, timeout)
    firstTokenWindow = firstTokenWindow !== undefined ? Math.min(firstTokenWindow, timeout) : undefined
  }
  return { window, firstTokenWindow }
}

export interface ChatStreamAccumulator {
  /** Feed one chunk; return true when the chunk was substantive progress. */
  feed(chunk: unknown): boolean
  finishReason?: unknown
}

/**
 * Feed chunks into an accumulator under a watchdog. The injected clock
 * is consulted before each chunk; a fired watchdog with no finish
 * reason raises the timeout message. With a finish reason in hand a
 * stall is teardown, so the completed response is kept (Hermes rule).
 */
export function consumeChatStream(
  chunks: Iterable<unknown>,
  acc: ChatStreamAccumulator,
  windows: { window: number; firstTokenWindow?: number } | null,
  deps: { nowMs?: () => number; streamId?: string } = {},
): void {
  if (windows === null) {
    for (const chunk of chunks) acc.feed(chunk)
    return
  }
  const now = deps.nowMs ?? Date.now
  const watchdog = createStreamWatchdog({
    ...(deps.streamId !== undefined ? { streamId: deps.streamId } : {}),
    window: windows.window,
    ...(windows.firstTokenWindow !== undefined ? { firstTokenWindow: windows.firstTokenWindow } : {}),
    nowMs: now,
  })
  try {
    for (const chunk of chunks) {
      if (watchdog.tick(now()) === "fire") break
      if (acc.feed(chunk)) watchdog.progress()
    }
    if (!watchdog.fired && watchdog.tick(now()) === "fire") {
      // fall through to the verdict below
    }
  } finally {
    const fired = watchdog.fired
    const message = watchdog.timeoutMessage()
    watchdog.finish()
    if (fired && !acc.finishReason) throw new Error(message)
  }
}

export function parseHermesAuxRouterConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-aux-router microlith (services-only, zero tools this wave).
 * Provides `hermes-aux-router`: task-class route resolution, health
 * quarantine, backoff planning, managed-local detection, and the
 * fallback recovery ladder over injected attempt/probe deps.
 */
export function createHermesAuxRouterFeature(deps: HermesAuxRouterDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-aux-router",
    apiVersion: 1,
    provides: ["hermes-aux-router"],
    configSchema: { parse: parseHermesAuxRouterConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const router = createHermesAuxRouter(deps)
      const service = {
        router,
        tasks: [...HERMES_AUX_TASKS],
        resolveTask: (task: HermesAuxTask, config: HermesAuxConfig) => router.resolveTask(task, config),
        healthKey: (route: HermesAuxRouteUnit) => hermesAuxHealthKey(route, deps.profileHome ?? "default"),
        planBackoff: (input: { attempt: number; retryAfterMs?: number }) => planHermesAuxBackoff({ ...input, rng: deps.rng }),
        detectManagedLocal: (alias: string, probeDeps: HermesLocalProbe & { baseUrl?: string }) => detectHermesManagedLocal(alias, probeDeps),
        createStreamWatchdog,
        driveAuxWatchdogs,
        chatStreamWindows,
        consumeChatStream,
      }
      ctx.services.set("hermes-aux-router", service)
      ctx.log("hermes-aux-router ready", {})
      return {}
    },
  })
}
