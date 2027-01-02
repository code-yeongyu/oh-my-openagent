import { isExcludedModel } from "@oh-my-opencode/omo-config-core"

import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { loadSenpiOmoConfig } from "../config-resolution"
import { RETIRED_MODEL_PROFILE_IDS } from "./builtin-profiles"
import { credentialRotationPolicy } from "./credential-policy"
import { customModelProviders } from "./custom-providers"
import { newProbeState, resolveDefaultModelProfile, type ProbeState } from "./default-profile"
import { authFailedDetails, noticeContent } from "./notice"
import {
  type AuthFailure,
  type ProbeRegistry,
  probeRequestAuth,
  probeRuntime,
  type RefreshUnavailableKeep,
  sanitizedAuthErrorDetail,
} from "./request-auth"
import { registerProjectModelProfileRpc, type ProjectModelProfileSession } from "./project-model-profile-rpc"
import { resolveModelProfile, resolveModelProfileRoute, type ModelProfileResolution } from "./resolve"

/**
 * Applies the active `model_profile` to the MAIN session model at session start.
 *
 * Session-scoped by construction: the apply path is the session-only model setter (senpi
 * `agent-session.ts` `persistDefault: false`), never the persisting one, which runs
 * `setDefaultModelAndProvider()` -> `settings.json` and would turn the profile into the very pin
 * that disables it on the next start. The component never
 * reads `settings.json` either - senpi's own `recommended-models` builtin and `/model` rewrite
 * `defaultProvider`/`defaultModel` on the same event, so those keys mean "last used", not "pinned".
 * The pin lives in `model_profile` itself as a literal `provider/model`.
 *
 * A rung counts only when the first turn could use it: `request-auth.ts` reproduces that turn's
 * credential resolution (per credential slot, then the model's own request configuration), so a
 * stored login that no longer refreshes drops its provider and a model whose headers do not
 * resolve drops only itself. The walk continues with the survivors.
 *
 * The session records the ordered route separately from the first model it can serve.
 * Senpi uses it for retries and restores the configured head at an eligible turn boundary.
 */

export const MODEL_PROFILE_APPLIED_TYPE = "omo-model-profile:applied"
export const MODEL_PROFILE_UNAVAILABLE_TYPE = "omo-model-profile:unavailable"
export const MODEL_PROFILE_UNKNOWN_TYPE = "omo-model-profile:unknown"

export interface ModelProfileComponentOptions {
  readonly loadConfig?: typeof loadSenpiOmoConfig
}

type SessionModelApi = {
  setSessionModel(model: unknown): Promise<boolean> | Promise<unknown> | boolean | void
  setSessionThinkingLevel?(level: string): void
}

type SessionRegistry = ProbeRegistry & {
  getAvailable(): readonly unknown[]
  getAll?(): readonly unknown[]
  find(provider: string, modelId: string): unknown
  getProviderAuthStatus?(provider: string): unknown
}

// Mirrors senpi-task's `asSenpiThinkingLevel` (packages/senpi-task/src/senpi/thinking-level.ts),
// which that package does not export publicly: omo.json spells the disabled level "none" where
// senpi spells it "off", "auto" and unknown tokens leave the session default alone.
const SENPI_THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

function asSenpiThinkingLevel(reasoning: string | undefined): string | undefined {
  if (reasoning === undefined) return undefined
  const normalized = reasoning === "none" ? "off" : reasoning
  return SENPI_THINKING_LEVELS.includes(normalized) ? normalized : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function sessionModelApi(pi: SenpiExtensionAPI): SessionModelApi | undefined {
  const candidate: unknown = pi
  if (!isRecord(candidate) || typeof candidate["setSessionModel"] !== "function") return undefined
  return candidate as unknown as SessionModelApi
}

// senpi's ExtensionContext.modelRegistry satisfies this structurally; untyped hosts yield undefined
// and the component stays silent rather than guessing a provider.
function extractRegistry(eventCtx: unknown): SessionRegistry | undefined {
  if (!isRecord(eventCtx)) return undefined
  const registry = eventCtx["modelRegistry"]
  if (!isRecord(registry)) return undefined
  if (typeof registry["getAvailable"] !== "function" || typeof registry["find"] !== "function") return undefined
  return registry as unknown as SessionRegistry
}

function extractSessionId(eventCtx: unknown): string | undefined {
  if (!isRecord(eventCtx)) return undefined
  const manager = eventCtx["sessionManager"]
  if (!isRecord(manager) || typeof manager["getSessionId"] !== "function") return undefined
  const id: unknown = Reflect.apply(manager["getSessionId"], manager, [])
  return typeof id === "string" ? id : undefined
}

function readProjectTrust(eventCtx: unknown): boolean {
  if (!isRecord(eventCtx) || typeof eventCtx["isProjectTrusted"] !== "function") return false
  return Reflect.apply(eventCtx["isProjectTrusted"], eventCtx, []) === true
}

function extractMode(eventCtx: unknown): string | undefined {
  return isRecord(eventCtx) && typeof eventCtx["mode"] === "string" ? eventCtx["mode"] : undefined
}

function extractAgentDir(eventCtx: unknown): string | undefined {
  return isRecord(eventCtx) && typeof eventCtx["agentDir"] === "string" ? eventCtx["agentDir"] : undefined
}

// senpi's ExtensionContext.ui, whose notify the desktop shows as a timeline row; a host without one
// keeps the log line only.
function extractNotify(eventCtx: unknown): ((message: string, level: "info" | "warning") => void) | undefined {
  if (!isRecord(eventCtx)) return undefined
  const ui = eventCtx["ui"]
  if (!isRecord(ui)) return undefined
  const notify: unknown = ui["notify"]
  if (typeof notify !== "function") return undefined
  return (message, level) => {
    Reflect.apply(notify, ui, [message, level])
  }
}

// A profile outcome is for the person running the session, never for the model: senpi hands every
// custom message to the model as user text in the next request, and one sent while the first prompt
// streams is delivered as a steer that costs a request of its own. The outcome is kept as a session
// entry, which no request carries; as startup bookkeeping it leaves no file behind for a session that
// never gets a conversation.
function recordOutcome(
  pi: SenpiExtensionAPI,
  customType: string,
  content: string,
  details?: Record<string, unknown>,
): void {
  pi.appendEntry?.(customType, details === undefined ? { content } : { content, details }, { startupBookkeeping: true })
}

// Only a fresh session may receive the profile: a resume/fork carries its own model history, a
// reload keeps the running session, and a `--model` flag or scoped model is explicit user state.
// A session_start without any provenance is treated as explicit too: senpi omits the field on a
// `--model` run, and silently overriding an unknown origin would clobber the user's choice.
function isFreshSessionWithoutExplicitModel(payload: unknown): boolean {
  if (!isRecord(payload)) return false
  const reason = payload["reason"]
  if (reason !== "startup" && reason !== "new") return false
  const provenance = payload["initialModelProvenance"]
  if (typeof provenance !== "string") return false
  return provenance !== "cli" && provenance !== "scoped"
}

// Lanes have no TUI surface yet: the terminal shows neither the lane nor its reasoning, so an
// interactive TUI session keeps the model the user started with. The desktop (rpc) and headless
// runs still apply the profile.
function isTuiSession(eventCtx: unknown): boolean {
  return extractMode(eventCtx) === "tui"
}

function extractCwd(pi: SenpiExtensionAPI, eventCtx: unknown): string {
  if (pi.cwd !== undefined) return pi.cwd
  if (isRecord(eventCtx) && typeof eventCtx["cwd"] === "string") return eventCtx["cwd"]
  return process.cwd()
}

function modelSelectors(models: readonly unknown[]): string[] {
  const selectors: string[] = []
  for (const model of models) {
    if (!isRecord(model)) continue
    const provider = model["provider"]
    const id = model["id"]
    if (typeof provider === "string" && typeof id === "string") selectors.push(`${provider}/${id}`)
  }
  return selectors
}

function providerOf(selector: string): string {
  return selector.slice(0, selector.indexOf("/"))
}

function logSkippedCandidate(ctx: ComponentContext, failure: AuthFailure): void {
  const candidate = `${failure.provider}/${failure.model}`
  ctx.logger.warn(
    `omo-senpi: model profile skipped ${candidate}: request auth did not resolve (${failure.reason}, ${failure.errorKind})`,
    {
      provider: failure.provider,
      model: failure.model,
      reason: failure.reason,
      errorKind: failure.errorKind,
    },
  )
  if (process.env.OMO_DEBUG) {
    ctx.logger.info(`omo-senpi: model profile skipped ${candidate}: ${sanitizedAuthErrorDetail(failure.error)}`)
  }
}

// A kept candidate whose login refresh failed transiently may still fail on the first turn; this
// line (class/code fingerprints only) is what makes that failure diagnosable afterwards.
function logKeptOnTransientRefresh(ctx: ComponentContext, keep: RefreshUnavailableKeep): void {
  ctx.logger.warn(
    `omo-senpi: model profile kept ${keep.provider}/${keep.model}: its login refresh failed transiently at session start (${keep.errorKind}, ${keep.causeKind}); the first turn retries it`,
    { provider: keep.provider, model: keep.model, errorKind: keep.errorKind, causeKind: keep.causeKind },
  )
}

type ProbedResolution = {
  readonly resolution: ModelProfileResolution
  readonly model: unknown
  readonly failures: AuthFailure[]
}

// Each failed probe removes at least one selector (the whole provider for a credential failure,
// the one model for a request-configuration failure), so the walk ends after at most one pass per
// available selector. A literal pin is the user's explicit choice and is never swapped, so it is
// not probed; a host whose registry exposes no runtime keeps the plain walk.
async function resolveWithRequestAuth(
  ctx: ComponentContext,
  registry: SessionRegistry,
  agentDir: string | undefined,
  profiles: Parameters<typeof resolveModelProfile>[0]["profiles"],
  active: string,
  excludeModels: readonly string[] | undefined,
  state: ProbeState = newProbeState(),
): Promise<ProbedResolution> {
  // An excluded model is never a candidate, a literal pin included: exclude_models wins everywhere.
  const available = modelSelectors(registry.getAvailable()).filter((selector) => !isExcludedModel(selector, excludeModels))
  const customProviders = customModelProviders(agentDir)
  const { excludedProviders, excludedSelectors, failures } = state
  const resolve = () =>
    resolveModelProfile({
      profiles,
      active,
      customProviders,
      availableModels: available.filter(
        (selector) => !excludedSelectors.has(selector) && !excludedProviders.has(providerOf(selector)),
      ),
    })
  const runtime = probeRuntime(registry)
  const mayRotate = credentialRotationPolicy(registry, agentDir)
  let resolution = resolve()
  let model: unknown
  while (resolution.kind === "resolved") {
    model = registry.find(resolution.provider, resolution.modelId)
    if (model === undefined || resolution.profile.source === "pin" || runtime === undefined) break
    const failure = await probeRequestAuth(
      registry,
      runtime,
      mayRotate,
      resolution.provider,
      resolution.modelId,
      model,
      (keep) => logKeptOnTransientRefresh(ctx, keep),
    )
    if (failure === undefined) break
    failures.push(failure)
    logSkippedCandidate(ctx, failure)
    if (failure.reason === "request") excludedSelectors.add(`${failure.provider}/${failure.model}`)
    else excludedProviders.add(failure.provider)
    resolution = resolve()
  }
  return { resolution, model, failures }
}

// A saved `model_profile` naming a retired builtin (`recommended`, #10029) starts the unset
// default. A user's own `model_profiles` entry of that name is their profile and still applies.
function isRetiredProfile(name: string, userProfiles: Readonly<Record<string, unknown>> | undefined): boolean {
  return RETIRED_MODEL_PROFILE_IDS.has(name) && userProfiles?.[name] === undefined
}

// One line per extension instance (one per process): every session start re-reads the same
// config, and the user's file is never rewritten, so repeating it would only add noise.
function logRetiredProfileOnce(ctx: ComponentContext, logged: Set<string>, name: string): void {
  if (logged.has(name)) return
  logged.add(name)
  ctx.logger.info(
    `omo-senpi: model_profile "${name}" is retired; starting on Daily · Normal (or the first lane that resolves). Remove it from omo.json to silence this.`,
  )
}

/** Runtime contract also used by local hosts forwarding the lead's resolved route. */
export const SESSION_MODEL_ROUTE_APPLY = "omo.session.model_route.apply"

function routeSetter(eventCtx: unknown) {
  if (!isRecord(eventCtx) || !isRecord(eventCtx.sessionSettings)) return undefined
  const { sessionSettings } = eventCtx
  if (typeof sessionSettings.applyModelRoute !== "function") return undefined
  const apply = sessionSettings.applyModelRoute
  return async (route: unknown, initial?: { provider: string; id: string }) =>
    await Reflect.apply(apply, sessionSettings, [route, initial]) === true
}

function compileRoute(
  config: ReturnType<typeof loadSenpiOmoConfig>["config"],
  registry: SessionRegistry,
  eventCtx: unknown,
  resolution: Extract<ModelProfileResolution, { kind: "resolved" }>,
) {
  const models = resolveModelProfileRoute({
    profiles: config.model_profiles,
    active: resolution.profile.id,
    availableModels: modelSelectors(registry.getAll?.() ?? registry.getAvailable()),
    customProviders: customModelProviders(extractAgentDir(eventCtx)),
  }).filter(({ provider, modelId }) => !isExcludedModel(`${provider}/${modelId}`, config.exclude_models))
    .map(({ provider, modelId: id, reasoning }) => ({ provider, id, thinkingLevel: asSenpiThinkingLevel(reasoning) }))
  return { profileId: resolution.profile.id, models }
}

export function createModelProfileComponent(options: ModelProfileComponentOptions = {}): OmoSenpiComponent {
  const loadConfig = options.loadConfig ?? loadSenpiOmoConfig
  return {
    name: "model-profile",
    register(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
      // One apply per session id; a host that reports no id gets exactly one apply per extension
      // instance, which is the conservative reading of "never clobber twice".
      const appliedSessions = new Set<string>()
      const loggedRetiredProfiles = new Set<string>()
      let rpcSession: ProjectModelProfileSession | undefined
      registerProjectModelProfileRpc(pi, () => rpcSession)
      let sessionContext: unknown
      pi.rpc?.handle?.(SESSION_MODEL_ROUTE_APPLY, async (data) => {
        if (!isRecord(data)) return false
        const eventCtx = sessionContext
        const apply = routeSetter(eventCtx)
        if (!apply) return false
        if (isRecord(data.route) && data.route.inherited === true) return await apply(data.route)
        if (typeof data.profileId !== "string") return false
        const registry = extractRegistry(eventCtx)
        if (!registry) return false
        const config = loadConfig({ cwd: extractCwd(pi, eventCtx) }).config
        const { resolution } = await resolveWithRequestAuth(
          ctx, registry, extractAgentDir(eventCtx), config.model_profiles, data.profileId, config.exclude_models,
        )
        if (resolution.kind !== "resolved" || resolution.profile.source === "pin") return false
        return await apply({
          ...compileRoute(config, registry, eventCtx, resolution),
          explicit: true,
          ...(data.revertPolicy === "never" || data.revertPolicy === "cooldown-expiry" || data.revertPolicy === "turn"
            ? { revertPolicy: data.revertPolicy } : {}),
        }, { provider: resolution.provider, id: resolution.modelId })
      })
      pi.on("session_start", async (payload, eventCtx) => {
        sessionContext = eventCtx
        rpcSession = { cwd: extractCwd(pi, eventCtx), isProjectTrusted: () => readProjectTrust(eventCtx) }
        if (isTuiSession(eventCtx) || !isFreshSessionWithoutExplicitModel(payload)) return
        const sessionId = extractSessionId(eventCtx) ?? ""
        if (appliedSessions.has(sessionId)) return
        appliedSessions.add(sessionId)

        const config = loadConfig({ cwd: extractCwd(pi, eventCtx) }).config
        const configured = config.model_profile
        const named = configured !== undefined && configured.trim().length > 0 ? configured : undefined
        const explicit = named !== undefined && isRetiredProfile(named, config.model_profiles) ? undefined : named
        if (named !== undefined && explicit === undefined) logRetiredProfileOnce(ctx, loggedRetiredProfiles, named)

        const registry = extractRegistry(eventCtx)
        if (registry === undefined) {
          ctx.logger.warn("omo-senpi: model profile skipped - no model registry on the session context")
          return
        }
        const api = sessionModelApi(pi)
        if (api === undefined) {
          ctx.logger.warn("omo-senpi: model profile skipped - this senpi runtime has no setSessionModel")
          return
        }

        const mode = extractMode(eventCtx)
        const probes = newProbeState()
        const resolveFor = (profileId: string) =>
          resolveWithRequestAuth(
            ctx,
            registry,
            extractAgentDir(eventCtx),
            config.model_profiles,
            profileId,
            config.exclude_models,
            probes,
          )
        const { resolution, model, failures } =
          explicit === undefined ? await resolveDefaultModelProfile(resolveFor) : await resolveFor(explicit)
        let content = noticeContent(resolution, failures, mode)

        if (resolution.kind !== "resolved") {
          const customType = resolution.kind === "unknown" ? MODEL_PROFILE_UNKNOWN_TYPE : MODEL_PROFILE_UNAVAILABLE_TYPE
          const details =
            resolution.kind === "unavailable" && failures.length > 0
              ? { profile: resolution.profile.id, ...authFailedDetails(failures) }
              : undefined
          recordOutcome(pi, customType, content, details)
          // The notice names the step the user can take. The unset default falling back to the session's
          // own model is quiet detail; a profile the user chose, or a stored login that failed, warns.
          extractNotify(eventCtx)?.(content, explicit === undefined && failures.length === 0 ? "info" : "warning")
          ctx.logger.warn(content)
          return
        }

        if (model === undefined) {
          const message = `OmO Native: model profile "${resolution.profile.id}" resolved ${resolution.provider}/${resolution.modelId} but the registry no longer lists it; the session keeps its current model. Choose another model for this profile in Settings`
          recordOutcome(pi, MODEL_PROFILE_UNAVAILABLE_TYPE, message)
          // The user can act on it (pick another model), so it reaches them, not only the log (#11365 review).
          extractNotify(eventCtx)?.(message, "warning")
          ctx.logger.warn(message)
          return
        }
        const apply = resolution.profile.source === "pin" ? undefined : routeSetter(eventCtx)
        if (apply) {
          const route = compileRoute(config, registry, eventCtx, resolution)
          const applied = await apply(route, { provider: resolution.provider, id: resolution.modelId })
          if (!applied) return
          content = noticeContent(resolution, failures, mode, true)
        } else {
          await api.setSessionModel(model)
          const thinkingLevel = asSenpiThinkingLevel(resolution.reasoning)
          if (thinkingLevel !== undefined) api.setSessionThinkingLevel?.(thinkingLevel)
        }
        const selectedModel = `${resolution.provider}/${resolution.modelId}`
        recordOutcome(pi, MODEL_PROFILE_APPLIED_TYPE, content, {
          profile: resolution.profile.id,
          model: selectedModel,
          skipped: [...resolution.skipped],
          ...(resolution.reasoning !== undefined ? { reasoning: resolution.reasoning } : {}),
          ...authFailedDetails(failures),
        })
        // A stored login that failed is the one step the user can take: it reaches them (#11365 review).
        if (failures.length > 0) extractNotify(eventCtx)?.(content, "warning")
        ctx.logger.info(content, { profile: resolution.profile.id, model: selectedModel })
      })
    },
  }
}
