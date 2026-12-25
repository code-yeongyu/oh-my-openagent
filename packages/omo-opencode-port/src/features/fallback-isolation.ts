import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve, sep } from "node:path"
import {
  ApfsBackend,
  BlockCloneBackend,
  BtrfsBackend,
  OverlayfsBackend,
  RcopyBackend,
  ReflinkBackend,
  ZfsBackend,
  ensureIsolation,
} from "@oh-my-opencode/isolation-core"
import { defineFeature, type MicroFeature, type Registration } from "../kernel/micro-feature.ts"

// fallback: reactive model fallback on failure events. V1 hosts emit
// "session.error" with a properties payload; V2 hosts emit
// "session.step.failed" / "session.execution.failed" with a data payload
// (no "session.error" exists in the V2 event union), so the handler reads
// both shapes and tracks the per-session model from step.started /
// model.selected events, which are the shapes that carry the model. The
// chain lookup is pure (nextModel); the actual switch goes through the
// injected "model-switcher" client port in services (or feature deps),
// never the prompt injector. index.ts registers host-backed switchers (V1
// client.session.update, V2 ctx.session.switchModel({sessionID, model}))
// keyed by sessionID. Every attempted switch is recorded in
// "fallback.switches"; delivered, undelivered, and failed switches are all
// logged with reason codes, never reported as success unless delivered.
// Config placement: chains survive only under the durable [opencode]
// block, {"opencode":{"fallback":{"chains":{...}}}} in ~/.omo/omo.jsonc;
// a top-level "fallback" key is stripped by schema resolution.
// params: the same feature owns per-request generation params (slot
// "request.context.params", V1 "chat.params"). Config section
// durable["fallback"].params (options section "fallback" as fallback source)
// writes ONLY typed contract fields: portable generation knobs
// (temperature/topP/topK/maxTokens plus V2-only frequencyPenalty/
// presencePenalty/seed/stop) and provider-native effort/thinking keys under
// their typed provider guards (anthropic effort/thinking, openai
// reasoningEffort). Off by default: no params config means untouched.
// isolation: real contained spawn. isolation-core clones the source tree
// (filesystem backends; rcopy is the always-available fallback) and the
// command then runs via /bin/sh -c with a scrubbed env and a cwd contained
// in that workspace. That is workspace+env containment, not an OS sandbox:
// a command can still reference absolute paths outside the workspace.

export interface SwitchModelInput {
  sessionID?: string
  providerID: string
  fromModelID: string
  toModelID: string
  agent?: string
}

export interface SwitchModelPort {
  switchModel(input: SwitchModelInput): Promise<unknown> | unknown
}

// Anthropic native thinking union (@opencode/ai anthropic-messages protocol
// options: thinking type enabled requires budgetTokens; adaptive and
// disabled/between_tools carry no budget).
export type FallbackThinkingConfig =
  | { type: "enabled"; budgetTokens: number }
  | { type: "adaptive" }
  | { type: "disabled" }
  | { type: "between_tools" }

// Per-request params under durable["fallback"].params. Portable fields are
// typed on both hosts: V2 SessionRequestOptions extends
// GenerationOptionsFields (maxTokens/temperature/topP/topK/frequencyPenalty/
// presencePenalty/seed/stop) inside the options record; V1 chat.params
// output carries temperature/topP/topK/maxOutputTokens top-level plus an
// options bag. effort/thinking are NOT portable fields: effort maps to the
// anthropic native options.effort key (anthropic-messages options) or the
// openai-responses native options.reasoningEffort key, each only under its
// provider guard; thinking maps to anthropic options.thinking only.
export interface FallbackParamsConfig {
  temperature?: number
  topP?: number
  topK?: number
  maxTokens?: number
  frequencyPenalty?: number
  presencePenalty?: number
  seed?: number
  stop?: string[]
  effort?: string
  thinking?: FallbackThinkingConfig
  providers?: string[]
  models?: string[]
}

export interface FallbackConfig {
  chains?: Record<string, string[]>
  params?: FallbackParamsConfig
}

export interface FallbackFeatureDeps {
  switchModel?: SwitchModelPort | ((input: SwitchModelInput) => Promise<unknown> | unknown)
}

export const MODEL_SWITCHER_KEY = "model-switcher"
export const FALLBACK_SWITCHES_KEY = "fallback.switches"

export function nextModel(chain: string[], current: string): string | undefined {
  if (chain.length === 0) return undefined
  const exact = chain.indexOf(current)
  if (exact >= 0) return chain[exact + 1]
  const suffix = chain.findIndex(
    (entry) => entry.endsWith(`/${current}`) || current.endsWith(`/${entry}`),
  )
  if (suffix >= 0) return chain[suffix + 1]
  return chain[0]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function strField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function numField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function strArrayField(record: Record<string, unknown>, key: string): string[] | undefined {
  const value = record[key]
  if (!Array.isArray(value)) return undefined
  const out = value.filter((v): v is string => typeof v === "string" && v.length > 0)
  return out.length > 0 ? out : undefined
}

function parseThinkingConfig(input: unknown): FallbackThinkingConfig | undefined {
  if (!isRecord(input)) return undefined
  const type = strField(input, "type")
  if (type === "enabled") {
    const budgetTokens = numField(input, "budgetTokens") ?? numField(input, "budget_tokens")
    if (budgetTokens === undefined || budgetTokens <= 0) return undefined
    return { type: "enabled", budgetTokens }
  }
  if (type === "adaptive" || type === "disabled" || type === "between_tools") return { type }
  return undefined
}

function parseParamsConfig(input: unknown): FallbackParamsConfig | undefined {
  if (!isRecord(input)) return undefined
  const out: FallbackParamsConfig = {}
  for (const key of ["temperature", "topP", "topK", "maxTokens", "frequencyPenalty", "presencePenalty", "seed"] as const) {
    const value = numField(input, key)
    if (value !== undefined) out[key] = value
  }
  const stop = strArrayField(input, "stop")
  if (stop) out.stop = stop
  const effort = strField(input, "effort")
  if (effort) out.effort = effort
  const thinking = parseThinkingConfig(input["thinking"])
  if (thinking) out.thinking = thinking
  const providers = strArrayField(input, "providers")
  if (providers) out.providers = providers.map((p) => p.toLowerCase())
  const models = strArrayField(input, "models")
  if (models) out.models = models.map((m) => m.toLowerCase())
  return Object.keys(out).length > 0 ? out : undefined
}

function mergeParamsConfig(base: FallbackParamsConfig | undefined, over: FallbackParamsConfig | undefined): FallbackParamsConfig | undefined {
  if (!base) return over
  if (!over) return base
  return { ...base, ...over }
}

// Effective params: durable section (ctx.config, already schema-parsed by
// the composer, re-parsed here so direct ctx injection works the same) wins
// per key over the plugin-options section ctx.options["fallback"].
function paramsConfigOf(ctx: { config: FallbackConfig; options: Record<string, unknown> }): FallbackParamsConfig | undefined {
  const fromDurable = parseParamsConfig(isRecord(ctx.config) ? ctx.config["params"] : undefined)
  const optionsSection = isRecord(ctx.options) && isRecord(ctx.options["fallback"]) ? ctx.options["fallback"] : undefined
  const fromOptions = optionsSection ? parseParamsConfig(optionsSection["params"]) : undefined
  return mergeParamsConfig(fromOptions, fromDurable)
}

function parseFallbackConfig(input: unknown): FallbackConfig {
  if (!isRecord(input)) return {}
  const out: FallbackConfig = {}
  const raw = input["chains"]
  if (isRecord(raw)) {
    const chains: Record<string, string[]> = {}
    for (const [key, value] of Object.entries(raw)) {
      if (Array.isArray(value)) chains[key] = value.filter((v): v is string => typeof v === "string")
    }
    out.chains = chains
  }
  const params = parseParamsConfig(input["params"])
  if (params) out.params = params
  return out
}

function switchesOf(services: Map<string, unknown>): unknown[] {
  const existing = services.get(FALLBACK_SWITCHES_KEY)
  if (Array.isArray(existing)) return existing
  const created: unknown[] = []
  services.set(FALLBACK_SWITCHES_KEY, created)
  return created
}

async function invokeSwitcher(port: unknown, input: SwitchModelInput): Promise<boolean> {
  if (typeof port === "function") {
    await (port as (i: SwitchModelInput) => unknown)(input)
    return true
  }
  if (!isRecord(port)) return false
  const candidateKeys = ["switchModel", "switch", "setModel", "updateModel"] as const
  for (const key of candidateKeys) {
    const fn = port[key]
    if (typeof fn === "function") {
      await (fn as (i: SwitchModelInput) => unknown).call(port, input)
      return true
    }
  }
  return false
}

export interface ModelRef {
  providerID: string
  id: string
}

export function modelRefOf(input: SwitchModelInput): ModelRef {
  const to = input.toModelID.trim()
  const slash = to.indexOf("/")
  if (slash > 0) return { providerID: to.slice(0, slash), id: to.slice(slash + 1) }
  return { providerID: input.providerID, id: to }
}

function boundFn(record: unknown, key: string): ((arg: never) => unknown) | undefined {
  if (!isRecord(record)) return undefined
  const fn = record[key]
  return typeof fn === "function" ? (fn as (arg: never) => unknown).bind(record) : undefined
}

function requireSessionID(input: SwitchModelInput): string {
  if (!input.sessionID) {
    throw new Error("model switch unavailable: sessionID missing on fallback event")
  }
  return input.sessionID
}

async function callSessionUpdate(
  update: (arg: never) => unknown,
  sessionID: string,
  model: ModelRef,
): Promise<unknown> {
  try {
    return await update({ path: { id: sessionID }, body: { model } } as never)
  } catch {
    const modelText = model.providerID ? `${model.providerID}/${model.id}` : model.id
    return await update({ path: { id: sessionID }, body: { model: modelText } } as never)
  }
}

/** V1 host switcher: structural client.session.update({path:{id}, body:{model}}). */
export function createHostModelSwitcher(client: unknown): SwitchModelPort {
  return {
    async switchModel(input: SwitchModelInput): Promise<unknown> {
      const sessionID = requireSessionID(input)
      const session = isRecord(client) ? client["session"] : undefined
      const model = modelRefOf(input)
      const update = boundFn(session, "update")
      if (update) return await callSessionUpdate(update, sessionID, model)
      const alt = boundFn(session, "switchModel") ?? boundFn(session, "setModel") ?? boundFn(session, "switch")
      if (alt) {
        return await alt({ sessionID, modelID: model.id, providerID: model.providerID, model } as never)
      }
      throw new Error("model switch unavailable: host client session has no update/switchModel/setModel port")
    },
  }
}

/** V2 host switcher: ctx.session.switchModel({sessionID, model:{providerID,id}})
 * per SessionSwitchModelInput in @opencode/client 2.5.1. modelRefOf splits the
 * chain entry on the FIRST slash only, because model ids contain slashes
 * (openrouter/meta/muse-ember-1.1:free is provider "openrouter", id
 * "meta/muse-ember-1.1:free"). Passing the full "provider/model" string as a
 * modelID field is not the typed shape and does not persist. */
export function createV2ModelSwitcher(session: unknown): SwitchModelPort {
  return {
    async switchModel(input: SwitchModelInput): Promise<unknown> {
      const sessionID = requireSessionID(input)
      if (!isRecord(session)) {
        throw new Error("model switch unavailable: no V2 session port")
      }
      const model = modelRefOf(input)
      const switchModel = boundFn(session, "switchModel")
      if (switchModel) return await switchModel({ sessionID, model } as never)
      const update = boundFn(session, "update")
      if (update) return await callSessionUpdate(update, sessionID, model)
      const alt = boundFn(session, "setModel") ?? boundFn(session, "switch")
      if (alt) {
        return await alt({ sessionID, modelID: model.id, providerID: model.providerID, model } as never)
      }
      throw new Error("model switch unavailable: V2 session has no switchModel/update/setModel port")
    },
  }
}

interface SessionErrorView {
  type: string
  // The chosen payload record: V1 "properties" when present, else V2 "data".
  // Kept under the historical name for callers that read properties directly.
  properties: Record<string, unknown>
  sessionID?: string
  agent?: string
  providerID?: string
  modelID?: string
  assistantMessageID?: string
}

// V2 failure events carry no model (data is {sessionID, assistantMessageID?,
// error}); the model rides on session.step.started / session.model.selected /
// session.created. V1 session.error carries providerID/modelID in properties
// (or, in the V1 schema shape, providerID inside data.error.data). Resolve
// provider/model from every carrier, in payload order.
const FALLBACK_FAILURE_TYPES = new Set(["session.error", "session.step.failed", "session.execution.failed"])
const FALLBACK_TRACKING_TYPES = new Set(["session.step.started", "session.model.selected", "session.created"])

function modelRefFieldsOf(record: Record<string, unknown>): { providerID?: string; modelID?: string } {
  const model = record["model"]
  if (typeof model === "string" && model.length > 0) {
    const slash = model.indexOf("/")
    return slash > 0 ? { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) } : { modelID: model }
  }
  if (isRecord(model)) {
    return { providerID: strField(model, "providerID"), modelID: strField(model, "id") ?? strField(model, "modelID") }
  }
  return {}
}

function errorDataOf(record: Record<string, unknown>): Record<string, unknown> {
  const err = isRecord(record["error"]) ? record["error"] : {}
  return isRecord(err["data"]) ? err["data"] : err
}

function errorViewOf(input: unknown): SessionErrorView | undefined {
  if (!isRecord(input)) return undefined
  let eventRaw = isRecord(input["event"]) ? input["event"] : input
  if (isRecord(eventRaw["event"]) && strField(eventRaw["event"] as Record<string, unknown>, "type")) {
    eventRaw = eventRaw["event"] as Record<string, unknown>
  }
  const type = strField(eventRaw, "type")
  if (!type) return undefined
  const properties = isRecord(eventRaw["properties"]) ? eventRaw["properties"] : {}
  const data = isRecord(eventRaw["data"]) ? eventRaw["data"] : {}
  const payload: Record<string, unknown> = Object.keys(properties).length > 0 ? properties : data
  const fromModel = modelRefFieldsOf(payload)
  const fromEventModel = modelRefFieldsOf(eventRaw)
  const errData = errorDataOf(payload)
  return {
    type,
    properties: payload,
    sessionID: strField(eventRaw, "sessionID") ?? strField(payload, "sessionID"),
    agent: strField(payload, "agent") ?? strField(payload, "agentID") ?? strField(eventRaw, "agent"),
    providerID: strField(payload, "providerID") ?? fromModel.providerID ?? strField(errData, "providerID") ?? fromEventModel.providerID,
    modelID: strField(payload, "modelID") ?? fromModel.modelID ?? fromEventModel.modelID,
    assistantMessageID: strField(payload, "assistantMessageID") ?? strField(eventRaw, "assistantMessageID"),
  }
}

function chainFor(config: FallbackConfig, view: SessionErrorView): string[] | undefined {
  const chains = config.chains ?? {}
  const providerID = view.providerID ?? ""
  const modelID = view.modelID ?? ""
  const keys = [
    view.agent,
    providerID || undefined,
    providerID && modelID ? `${providerID}/${modelID}` : undefined,
    "*",
    "default",
  ]
  for (const key of keys) {
    if (key && Array.isArray(chains[key]) && chains[key].length > 0) return chains[key]
  }
  return undefined
}

// Provider/model of a params request, both host shapes: V2 bridge passes
// the raw SessionContext ({model:{id,providerID}}); V1 chat.params passes
// ({model: SDK Model {providerID,id}, provider: ProviderContext}).
function paramsRequestModelOf(input: Record<string, unknown>): { providerID: string; modelID: string } {
  const model = isRecord(input["model"]) ? input["model"] : {}
  const provider = isRecord(input["provider"]) ? input["provider"] : {}
  const providerInfo = isRecord(provider["info"]) ? provider["info"] : {}
  const providerID =
    strField(model, "providerID") ?? strField(providerInfo, "id") ?? strField(provider, "id") ?? ""
  const modelID = strField(model, "id") ?? strField(model, "modelID") ?? ""
  return { providerID, modelID }
}

function modelBaseOf(modelID: string): string {
  const slash = modelID.lastIndexOf("/")
  return (slash >= 0 ? modelID.slice(slash + 1) : modelID).toLowerCase()
}

// Anthropic native options guard (typed home: anthropic-messages protocol
// options effort/thinking). Provider id names anthropic, or the model base
// is a claude model served through an anthropic-compatible route.
function isAnthropicParamsRequest(providerID: string, modelID: string): boolean {
  return providerID.toLowerCase().includes("anthropic") || modelBaseOf(modelID).startsWith("claude-")
}

// OpenAI Responses native options guard (typed home: reasoningEffort in
// open-responses options). Conservative: the openai provider id or a gpt
// model base only.
function isOpenAIParamsRequest(providerID: string, modelID: string): boolean {
  return providerID.toLowerCase() === "openai" || modelBaseOf(modelID).startsWith("gpt-")
}

function paramsScopeMatches(params: FallbackParamsConfig, providerID: string, modelID: string): boolean {
  if (params.providers && params.providers.length > 0 && !params.providers.includes(providerID.toLowerCase())) return false
  if (params.models && params.models.length > 0) {
    const candidates = [modelID.toLowerCase(), `${providerID}/${modelID}`.toLowerCase()]
    if (!params.models.some((m) => candidates.includes(m))) return false
  }
  return true
}

// Apply configured params to the host output record. V1 output is detected
// by its seeded top-level generation fields (temperature/topP/topK/
// maxOutputTokens): portable knobs land top-level there (maxTokens config
// maps to maxOutputTokens) and native effort/thinking land in the options
// bag. V2 bridge output is {options} only (SessionRequestOptions): every
// typed knob lands in that record. Untyped keys are never invented.
function applyParamsConfig(params: FallbackParamsConfig, input: Record<string, unknown>, output: Record<string, unknown>): void {
  const { providerID, modelID } = paramsRequestModelOf(input)
  if (!paramsScopeMatches(params, providerID, modelID)) return
  const anthropic = isAnthropicParamsRequest(providerID, modelID)
  const openai = !anthropic && isOpenAIParamsRequest(providerID, modelID)
  const isV1Output =
    "temperature" in output || "topP" in output || "topK" in output || "maxOutputTokens" in output
  let optionsBag: Record<string, unknown> | undefined
  const ensureOptionsBag = (): Record<string, unknown> => {
    if (!optionsBag) {
      optionsBag = isRecord(output["options"]) ? output["options"] : {}
      output["options"] = optionsBag
    }
    return optionsBag
  }
  if (isV1Output) {
    if (params.temperature !== undefined) output["temperature"] = params.temperature
    if (params.topP !== undefined) output["topP"] = params.topP
    if (params.topK !== undefined) output["topK"] = params.topK
    if (params.maxTokens !== undefined) output["maxOutputTokens"] = params.maxTokens
  } else {
    const bag = params.temperature !== undefined || params.topP !== undefined || params.topK !== undefined ||
      params.maxTokens !== undefined || params.frequencyPenalty !== undefined || params.presencePenalty !== undefined ||
      params.seed !== undefined || params.stop !== undefined || (params.effort !== undefined && (anthropic || openai)) ||
      (params.thinking !== undefined && anthropic)
      ? ensureOptionsBag()
      : undefined
    if (bag) {
      if (params.temperature !== undefined) bag["temperature"] = params.temperature
      if (params.topP !== undefined) bag["topP"] = params.topP
      if (params.topK !== undefined) bag["topK"] = params.topK
      if (params.maxTokens !== undefined) bag["maxTokens"] = params.maxTokens
      if (params.frequencyPenalty !== undefined) bag["frequencyPenalty"] = params.frequencyPenalty
      if (params.presencePenalty !== undefined) bag["presencePenalty"] = params.presencePenalty
      if (params.seed !== undefined) bag["seed"] = params.seed
      if (params.stop !== undefined) bag["stop"] = [...params.stop]
    }
  }
  if (params.effort !== undefined && anthropic) ensureOptionsBag()["effort"] = params.effort
  else if (params.effort !== undefined && openai) ensureOptionsBag()["reasoningEffort"] = params.effort
  if (params.thinking !== undefined && anthropic) ensureOptionsBag()["thinking"] = { ...params.thinking }
}

export function createFallbackFeature(deps: FallbackFeatureDeps = {}): MicroFeature<FallbackConfig> {
  return defineFeature({
    name: "fallback",
    apiVersion: 1,
    provides: ["fallback"],
    configSchema: { parse: parseFallbackConfig },
    init(ctx) {
      const switches = switchesOf(ctx.services)
      const tracks = new Map<string, { providerID?: string; modelID?: string; agent?: string; episode?: string; switchedEpisode?: string }>()
      if (!ctx.config?.chains || Object.keys(ctx.config.chains).length === 0) {
        ctx.log("[fallback] no chains configured; reactive fallback inactive. Set durable opencode.fallback.chains in ~/.omo/omo.jsonc under the [opencode] block (a top-level fallback key is stripped by schema resolution).")
      }
      const paramsConfig = paramsConfigOf(ctx)
      const paramsHandler = async (...args: unknown[]): Promise<void> => {
        if (!paramsConfig) return
        const input = isRecord(args[0]) ? args[0] : {}
        const output = isRecord(args[1]) ? args[1] : undefined
        if (!output) return
        applyParamsConfig(paramsConfig, input, output)
      }
      const handler = async (...args: unknown[]): Promise<void> => {
        const view = errorViewOf(args[0])
        if (!view) return
        // Tracking events carry the session model (V2 step/model/created
        // shapes); they never switch. V2 failure events carry no model, so
        // the tracked model is the current-model source for the switch.
        if (FALLBACK_TRACKING_TYPES.has(view.type)) {
          if (view.sessionID) {
            const track = tracks.get(view.sessionID) ?? {}
            if (view.providerID) track.providerID = view.providerID
            if (view.modelID) track.modelID = view.modelID
            if (view.agent) track.agent = view.agent
            if (view.assistantMessageID && view.assistantMessageID !== track.episode) {
              track.episode = view.assistantMessageID
              if (track.switchedEpisode !== view.assistantMessageID) track.switchedEpisode = undefined
            }
            tracks.set(view.sessionID, track)
          }
          return
        }
        if (!FALLBACK_FAILURE_TYPES.has(view.type)) return
        const track = view.sessionID ? tracks.get(view.sessionID) : undefined
        const providerID = view.providerID ?? track?.providerID ?? ""
        const modelID = view.modelID ?? track?.modelID ?? ""
        const agent = view.agent ?? track?.agent
        const sessionLabel = view.sessionID ?? "-"
        const episodeKey = view.assistantMessageID ?? track?.episode ?? view.sessionID
        // One switch per failure episode: a V2 step failure and the
        // execution failure that follows it describe the same failure, and
        // the second must not advance the chain a second time. A new
        // step.started (new assistantMessageID) clears the suppression.
        if (track && track.switchedEpisode !== undefined && episodeKey !== undefined && track.switchedEpisode === episodeKey) {
          ctx.log(`[fallback] switch skipped reason=already-switched type=${view.type} sessionID=${sessionLabel} episode=${episodeKey}`, { type: view.type, sessionID: view.sessionID })
          return
        }
        const effective: SessionErrorView = { ...view, providerID: providerID || undefined, modelID: modelID || undefined, ...(agent ? { agent } : {}) }
        const chain = chainFor(ctx.config, effective)
        if (!chain) {
          ctx.log(`[fallback] switch skipped reason=no-chain type=${view.type} sessionID=${sessionLabel} providerID=${providerID || "-"} modelID=${modelID || "-"}; configure durable opencode.fallback.chains in ~/.omo/omo.jsonc under the [opencode] block`, { type: view.type, sessionID: view.sessionID, providerID, modelID })
          return
        }
        const currentRef = providerID && modelID ? `${providerID}/${modelID}` : modelID
        const next = nextModel(chain, currentRef)
        if (!next || next === currentRef || next === modelID) {
          ctx.log(`[fallback] switch skipped reason=chain-exhausted type=${view.type} sessionID=${sessionLabel} from=${currentRef || "-"}`, { type: view.type, sessionID: view.sessionID, providerID, modelID })
          return
        }
        const record: SwitchModelInput = {
          providerID,
          fromModelID: modelID,
          toModelID: next,
          ...(view.sessionID ? { sessionID: view.sessionID } : {}),
          ...(agent ? { agent } : {}),
        }
        switches.push(record)
        const port = ctx.services.get(MODEL_SWITCHER_KEY) ?? deps.switchModel
        try {
          const delivered = await invokeSwitcher(port, record)
          if (!delivered) {
            ctx.log("[fallback] model switch not delivered; no model-switcher port registered", { ...record })
            return
          }
          ctx.log(`[fallback] model switched type=${view.type} sessionID=${sessionLabel} from=${currentRef || "-"} to=${next}`, { ...record })
          if (view.sessionID) {
            const switched = modelRefOf(record)
            const nextTrack = tracks.get(view.sessionID) ?? {}
            nextTrack.providerID = switched.providerID
            nextTrack.modelID = switched.id
            if (agent) nextTrack.agent = agent
            if (episodeKey !== undefined) nextTrack.switchedEpisode = episodeKey
            tracks.set(view.sessionID, nextTrack)
          }
        } catch (err) {
          ctx.log("[fallback] model switch failed", {
            error: err instanceof Error ? err.message : String(err),
            ...record,
          })
        }
      }
      // The params hook registers only when params config is present: off by
      // default means no slot at all (and no bridged context hook on V2), not
      // a registered no-op.
      const hooks: NonNullable<Registration["hooks"]> = [
        {
          slot: "event",
          mode: "open",
          handler: handler as (...args: never[]) => unknown,
        },
      ]
      if (paramsConfig) {
        hooks.push({
          slot: "request.context.params",
          mode: "open",
          handler: paramsHandler as (...args: never[]) => unknown,
        })
      }
      return { hooks }
    },
  })
}

export const ISOLATION_LEVEL = "workspace+env" as const
export const ISOLATED_SPAWN_DEFAULT_TIMEOUT_MS = 30_000
const ISOLATED_SPAWN_MAX_TIMEOUT_MS = 300_000
const ISOLATED_SPAWN_OUTPUT_CAP_BYTES = 64 * 1024

export interface IsolatedSpawnInput {
  command?: string
  prompt?: string
  cwd?: string
  timeoutMs?: number
}

export interface IsolatedSpawnResult {
  ok: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  workspace: string
  isolationLevel: typeof ISOLATION_LEVEL
  timedOut: boolean
  error?: string
}

function refused(error: string, message: string): IsolatedSpawnResult {
  return {
    ok: false,
    exitCode: null,
    stdout: "",
    stderr: message,
    workspace: "",
    isolationLevel: ISOLATION_LEVEL,
    timedOut: false,
    error,
  }
}

function parseTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return ISOLATED_SPAWN_DEFAULT_TIMEOUT_MS
  }
  return Math.min(Math.floor(value), ISOLATED_SPAWN_MAX_TIMEOUT_MS)
}

function cwdEscapesWorkspace(rawCwd: string): boolean {
  const sentinel = resolve("/__omo_isolated_workspace__")
  const candidate = isAbsolute(rawCwd) ? resolve(rawCwd) : resolve(sentinel, rawCwd)
  return candidate !== sentinel && !candidate.startsWith(sentinel + sep)
}

async function createIsolatedWorkspace(sourceRoot: string): Promise<string> {
  try {
    await stat(sourceRoot)
    const handle = await ensureIsolation({
      repoRoot: sourceRoot,
      id: `spawn-${randomUUID()}`,
      backends: [
        new ApfsBackend(),
        new BtrfsBackend(),
        new ZfsBackend(),
        new ReflinkBackend(),
        new OverlayfsBackend(),
        new BlockCloneBackend(),
        new RcopyBackend(),
      ],
    })
    return handle.mergedDir
  } catch {
    return mkdtemp(join(tmpdir(), "omo-isolated-"))
  }
}

async function resolveRunDir(workspace: string, rawCwd: string | undefined): Promise<string | undefined> {
  const candidate = rawCwd ? resolve(workspace, rawCwd) : workspace
  await mkdir(candidate, { recursive: true })
  const realWorkspace = await realpath(workspace)
  const realCandidate = await realpath(candidate)
  if (realCandidate !== realWorkspace && !realCandidate.startsWith(realWorkspace + sep)) return undefined
  return realCandidate
}

function killProcessTree(child: ChildProcess): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL")
      return
    } catch {
      // fall through to the direct kill
    }
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // child already gone
  }
}

interface ContainedRun {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError?: string
}

function runContained(command: string, runDir: string, workspace: string, timeoutMs: number): Promise<ContainedRun> {
  return new Promise((resolvePromise) => {
    const isWin = process.platform === "win32"
    const env: Record<string, string> = {
      PATH: process.env["PATH"] && process.env["PATH"].length > 0 ? process.env["PATH"] : "/usr/local/bin:/usr/bin:/bin",
      HOME: workspace,
      TMPDIR: workspace,
    }
    let child: ChildProcess
    try {
      child = spawn(isWin ? "cmd.exe" : "/bin/sh", isWin ? ["/d", "/s", "/c", command] : ["-c", command], {
        cwd: runDir,
        env,
        detached: !isWin,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (err) {
      resolvePromise({
        exitCode: null,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      })
      return
    }

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let truncated = false
    let settled = false

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, timeoutMs)

    const collect = (which: "stdout" | "stderr") => (chunk: Buffer) => {
      if (truncated) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const used = which === "stdout" ? stdoutBytes : stderrBytes
      const room = ISOLATED_SPAWN_OUTPUT_CAP_BYTES - used
      if (buf.length <= room) {
        if (which === "stdout") {
          stdoutChunks.push(buf)
          stdoutBytes += buf.length
        } else {
          stderrChunks.push(buf)
          stderrBytes += buf.length
        }
        return
      }
      if (room > 0) {
        if (which === "stdout") {
          stdoutChunks.push(buf.subarray(0, room))
          stdoutBytes += room
        } else {
          stderrChunks.push(buf.subarray(0, room))
          stderrBytes += room
        }
      }
      truncated = true
      killProcessTree(child)
    }
    child.stdout?.on("data", collect("stdout"))
    child.stderr?.on("data", collect("stderr"))

    const settle = (run: ContainedRun) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(run)
    }

    child.once("error", (err) => {
      settle({
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8") || err.message,
        timedOut,
        spawnError: err.message,
      })
    })
    child.once("close", (code, signal) => {
      settle({
        exitCode: timedOut || truncated || signal !== null ? null : code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      })
    })
  })
}

async function executeIsolatedSpawn(
  args: unknown,
  sourceRoot: string,
): Promise<IsolatedSpawnResult> {
  const record = isRecord(args) ? args : {}
  const command = strField(record, "command") ?? strField(record, "prompt")
  if (!command) return refused("missing_command", "isolated_spawn requires a command (or legacy prompt) string")
  const rawCwd = strField(record, "cwd")
  if (rawCwd !== undefined && cwdEscapesWorkspace(rawCwd)) {
    return refused("cwd_escape_refused", `cwd "${rawCwd}" escapes the isolated workspace`)
  }
  const timeoutMs = parseTimeoutMs(record["timeoutMs"])
  const created = await createIsolatedWorkspace(sourceRoot)
  let workspace: string
  try {
    workspace = await realpath(created)
  } catch {
    workspace = created
  }
  const runDir = await resolveRunDir(workspace, rawCwd).catch(() => undefined)
  if (runDir === undefined) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: `cwd "${rawCwd ?? ""}" escapes the isolated workspace`,
      workspace,
      isolationLevel: ISOLATION_LEVEL,
      timedOut: false,
      error: "cwd_escape_refused",
    }
  }
  const run = await runContained(command, runDir, workspace, timeoutMs)
  if (run.spawnError !== undefined) {
    return {
      ok: false,
      exitCode: null,
      stdout: run.stdout,
      stderr: run.stderr,
      workspace,
      isolationLevel: ISOLATION_LEVEL,
      timedOut: run.timedOut,
      error: "spawn_failed",
    }
  }
  return {
    ok: !run.timedOut && run.exitCode === 0,
    exitCode: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
    workspace,
    isolationLevel: ISOLATION_LEVEL,
    timedOut: run.timedOut,
  }
}

export function createIsolationFeature(): MicroFeature {
  return defineFeature({
    name: "isolation",
    apiVersion: 1,
    claims: { tools: ["isolated_spawn"] },
    init(ctx) {
      const sourceRoot =
        ctx.paths.projectDir || ctx.location.worktree || ctx.location.directory || process.cwd()
      return {
        tools: {
          isolated_spawn: {
            description:
              "Run a shell command in an isolated workspace: an isolation-core filesystem clone of the project when available, else a fresh temp dir. Env is scrubbed to PATH plus HOME and TMPDIR set to the workspace, cwd must be a relative subdir inside the workspace, timeout defaults to 30s (timeoutMs), output is capped at 64KB per stream, and the workspace is retained for inspection. This is workspace+env containment, not an OS-level sandbox. Args: command (or legacy prompt), cwd?, timeoutMs?. Returns {ok, exitCode, stdout, stderr, workspace, isolationLevel: 'workspace+env', timedOut}.",
            args: {
              command: { type: "string" },
              prompt: { type: "string" },
              cwd: { type: "string" },
              timeoutMs: { type: "number" },
            },
            async execute(args: unknown) {
              return executeIsolatedSpawn(args, sourceRoot)
            },
          },
        },
      }
    },
  })
}
