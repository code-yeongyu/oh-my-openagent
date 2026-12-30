// Which model answers for the resident Kibitzer, and what its child session looks like.
//
// The sidecar is pinned to one category (`memory.recall.category`, default `quick`): an advisor
// that reads a live transcript must never land on an arbitrary, possibly frontier-priced model, so
// the beyond-category ladder the reflection worker tolerates is refused here - the category's own
// chain is the only fallback ladder, carried into the child where the engine rotates rungs. One
// model outside it is not arbitrary: the one the user chose for this session. It answers when the
// default category has no connected model and the user configured none for it, and says so once. The
// ChildSpec is the normative tool registry: exactly the five read-only closures, bare envelopes
// (the seed IS the first user message), and turn completion (a silent turn is a finished turn).

import { describe } from "./describe-error"
import { loadKibitzerPersona, PERSONA_ASSET_FILENAMES } from "@oh-my-opencode/memory-core"
import { isExcludedModel, type OmoConfig } from "@oh-my-opencode/omo-config-core"

import type { ComponentLogger } from "../../../extension/types"
import {
  resolveCategory,
  type ChildHandle,
  type ChildModelRegistry,
  type ChildSpec,
  type CreateChildSession,
  type InProcessRunnerLike,
  type SenpiModelPort,
  type SenpiModelRegistryPort,
} from "@oh-my-opencode/senpi-task"
import { parseAvailableModels } from "@oh-my-opencode/senpi-task/category-resolver"

import { childModelChainSpec, type ChildModelChainSpec } from "../memory-child-model-chain"
import {
  resolveReflectionModel,
  type ReflectionModelCandidate,
  type ReflectionSessionModel,
  type ReflectionThinkingLevel,
} from "../worker/resolve-model"
import type { KibitzerSidecarChildInput } from "./sidecar"
import { orderKibitzerCandidatesByConnection } from "./sidecar-connected-order"
import type { KibitzerWakeConfiguration } from "./sidecar-outcome"
import { kibitzerStartLadder } from "./sidecar-start-ladder"
import { loadKibitzerTaskRuntime, type KibitzerTaskRuntime } from "./task-runtime"
import type { AnyKibitzerSidecarTool } from "./tools/result"

export const KIBITZER_SIDECAR_DEFAULT_CATEGORY = "quick"

export type KibitzerSidecarModelUnavailableCause =
  "registry_snapshot_unavailable" | "category_unavailable" | "beyond_category"

export type KibitzerSidecarModelResolution =
  | {
      readonly kind: "resolved"
      readonly category: string
      readonly model: string
      readonly thinking?: ReflectionThinkingLevel
      readonly fallbacks: readonly ReflectionModelCandidate[]
      readonly chain: ChildModelChainSpec
      /** Present when the session's own model answers because the category has none. */
      readonly sessionModelFor?: Pick<KibitzerWakeConfiguration, "category" | "missingProviders">
    }
  | {
      readonly kind: "unavailable"
      readonly category: string
      readonly cause: KibitzerSidecarModelUnavailableCause
      /** The category chain's providers with no connection, when the resolver knew them. */
      readonly missingProviders?: readonly string[]
    }

export interface KibitzerSidecarModelInput {
  /** `memory.recall.category`; defaults to {@link KIBITZER_SIDECAR_DEFAULT_CATEGORY}. */
  readonly category?: string
  readonly config: OmoConfig
  /** The parent's registry, captured synchronously at a hook; absent means no honest answer exists. */
  readonly registry: SenpiModelRegistryPort<SenpiModelPort> | undefined
  /** The model the user is working with, captured at the same hook. */
  readonly sessionModel?: ReflectionSessionModel | undefined
}

export function resolveKibitzerSidecarModel(input: KibitzerSidecarModelInput): KibitzerSidecarModelResolution {
  const resolution = resolveInCategory(input)
  if (resolution.kind === "resolved" || resolution.cause === "registry_snapshot_unavailable") return resolution
  const model = sessionModelFor(resolution.category, input)
  if (model === undefined) return resolution
  const { category, missingProviders } = resolution
  return {
    kind: "resolved",
    category,
    model,
    thinking: "low",
    fallbacks: [],
    chain: childModelChainSpec({ model, fallbacks: [] }),
    sessionModelFor: { category, ...(missingProviders === undefined ? {} : { missingProviders }) },
  }
}

/** The session's model, if it is connected and the user decided nothing about the default category. */
function sessionModelFor(category: string, input: KibitzerSidecarModelInput): string | undefined {
  const { config, registry, sessionModel } = input
  const own = config.categories?.[category]
  if (category !== KIBITZER_SIDECAR_DEFAULT_CATEGORY || sessionModel === undefined) return undefined
  if (own?.model !== undefined || own?.models !== undefined || own?.disable === true) return undefined
  const model = `${sessionModel.provider}/${sessionModel.id}`
  if (isExcludedModel(model, config.exclude_models)) return undefined
  return registry !== undefined && parseAvailableModels(registry.getAvailable()).models.includes(model)
    ? model
    : undefined
}

function resolveInCategory(input: KibitzerSidecarModelInput): KibitzerSidecarModelResolution {
  const category = input.category ?? KIBITZER_SIDECAR_DEFAULT_CATEGORY
  if (input.registry === undefined) return { kind: "unavailable", category, cause: "registry_snapshot_unavailable" }
  const resolution = resolveReflectionModel(category, input.config, input.registry)
  if (resolution.kind === "category_unavailable") {
    return {
      kind: "unavailable",
      category,
      cause: "category_unavailable",
      ...(resolution.missingProviders === undefined ? {} : { missingProviders: resolution.missingProviders }),
    }
  }
  // Category-sourced resolutions carry no `source`; registry_fallback / session_inherit do. Such a
  // resolution answers from OUTSIDE the pinned category, which the advisor refuses - and it hides
  // why the category itself came up empty, so the chain is asked again for the providers a `/login`
  // would revive; without them the notice can only offer the config-pin half of the fix.
  if (resolution.source !== undefined) {
    return { kind: "unavailable", category, cause: "beyond_category", ...chainProviders(category, input) }
  }
  // A pin wins even when unconnected; the sidecar child could not survive that, so the first
  // connected candidate leads whenever the availability list can say which one that is (#9216).
  const order = orderKibitzerCandidatesByConnection({
    category: resolution.category,
    config: input.config,
    registry: input.registry,
    model: resolution.model,
    ...(resolution.thinking === undefined ? {} : { thinking: resolution.thinking }),
    fallbacks: resolution.fallbacks,
  })
  if (order.kind === "none_connected") {
    return { kind: "unavailable", category, cause: "category_unavailable", missingProviders: order.missingProviders }
  }
  const chosen = order.kind === "ordered" ? order : resolution
  return {
    kind: "resolved",
    category: resolution.category,
    model: chosen.model,
    ...(chosen.thinking === undefined ? {} : { thinking: chosen.thinking }),
    fallbacks: chosen.fallbacks,
    chain: childModelChainSpec({ model: chosen.model, fallbacks: chosen.fallbacks }),
  }
}

/** The category chain's unconnected providers, when the chain failed for exactly that reason. */
function chainProviders(category: string, input: KibitzerSidecarModelInput): { missingProviders?: readonly string[] } {
  if (input.registry === undefined) return {}
  const chain = resolveCategory(category, input.config, input.registry)
  return chain.kind === "model_unavailable" && chain.missing_providers !== undefined
    ? { missingProviders: chain.missing_providers }
    : {}
}

export interface KibitzerSidecarSpecInput {
  readonly sessionId: string
  /** Child number within the session; part of the task id so a recreated child never reuses one. */
  readonly generation: number
  /** The primary agent's workspace: `read` and `grep` are scoped to it. */
  readonly cwd: string
  /** `recall/sidecars/<encoded-session>/`: the child's JSONL transcript is the audit trail. */
  readonly sessionDir: string
  readonly agentDir: string
  readonly projectTrusted?: boolean
  readonly modelRegistry: ChildModelRegistry | undefined
  readonly model: ChildSpec["model"]
  readonly chain: ChildModelChainSpec
  readonly thinkingLevel?: ChildSpec["thinkingLevel"]
  /** The persona text, read by the caller so a missing asset is reported as itself. */
  readonly systemPrompt: string
  /** The member-scoped closures, in registry order; the child may call these and nothing else. */
  readonly tools: readonly AnyKibitzerSidecarTool[]
  /** The seed (or reseed + wake) envelope: the child's first user message, verbatim. */
  readonly prompt: string
}

export function buildKibitzerSidecarSpec(input: KibitzerSidecarSpecInput): ChildSpec {
  return {
    taskId: `kibitzer-${input.sessionId}-${input.generation}`,
    cwd: input.cwd,
    sessionDir: input.sessionDir,
    agentDir: input.agentDir,
    ...(input.projectTrusted === undefined ? {} : { projectTrusted: input.projectTrusted }),
    ...(input.modelRegistry === undefined ? {} : { modelRegistry: input.modelRegistry }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...input.chain,
    ...(input.thinkingLevel === undefined ? {} : { thinkingLevel: input.thinkingLevel }),
    toolAllowlist: input.tools.map((tool) => tool.name),
    memberScopedToolNames: input.tools.map((tool) => tool.name),
    memberScopedTools: input.tools as ChildSpec["memberScopedTools"],
    depth: 1,
    parentSessionId: input.sessionId,
    rootSessionId: input.sessionId,
    systemPrompt: input.systemPrompt,
    promptEnvelope: "bare",
    completion: "turn",
    prompt: input.prompt,
  }
}

/** The recall category that had no model, and the session's model that answers for it. */
export interface KibitzerSessionModelNotice extends Pick<KibitzerWakeConfiguration, "category" | "missingProviders"> {
  readonly model: string
}

export type KibitzerSidecarStartCode =
  KibitzerSidecarModelUnavailableCause | "persona_unavailable" | "runtime_unavailable" | "session_create_failed"

/** A child that could not be started, named by the stage that refused; the sidecar backs off on it. */
export class KibitzerSidecarStartError extends Error {
  readonly code: KibitzerSidecarStartCode
  /** The pinned recall category a model-unavailable refusal names. */
  readonly category?: string
  /** The category chain's providers with no connection, when the resolver knew them. */
  readonly missingProviders?: readonly string[]

  constructor(
    code: KibitzerSidecarStartCode,
    message: string,
    options?: { readonly cause?: unknown; readonly category?: string; readonly missingProviders?: readonly string[] },
  ) {
    super(message, options)
    this.name = "KibitzerSidecarStartError"
    this.code = code
    if (options?.category !== undefined) this.category = options.category
    if (options?.missingProviders !== undefined) this.missingProviders = options.missingProviders
  }
}

/**
 * A permanent configuration state, not a transient start failure: the pinned recall category's
 * chain has no connected provider, or resolved only beyond the category (which the advisor
 * refuses). The wake that carries one is reported non-diagnostically and the observability lane
 * answers it with ONE actionable notice per session instead of the failure streak.
 */
export function kibitzerConfigurationFailure(error: unknown): KibitzerWakeConfiguration | undefined {
  if (!(error instanceof KibitzerSidecarStartError)) return undefined
  if (error.code !== "category_unavailable" && error.code !== "beyond_category") return undefined
  if (error.category === undefined) return undefined
  return {
    category: error.category,
    cause: error.code,
    ...(error.missingProviders === undefined ? {} : { missingProviders: error.missingProviders }),
  }
}

export interface KibitzerSidecarChildStarterOptions {
  readonly cwd: string
  readonly sessionDir: string
  /** The parent session's agent directory, read when a child starts. */
  readonly agentDir: () => string
  readonly category?: string
  readonly loadConfig: () => OmoConfig
  /** The newest registry snapshot the hooks captured; read at start time, never cached here. */
  readonly modelRegistry: () => ChildModelRegistry | undefined
  /** The newest model of the parent session the hooks captured. */
  readonly sessionModel?: () => ReflectionSessionModel | undefined
  /** Told when a child runs on the session's own model because the recall category has none. */
  readonly onSessionModel?: (notice: KibitzerSessionModelNotice) => void
  /** The parent session's project-trust decision, captured from the live hook ctx; omitted when unknown. */
  readonly projectTrusted?: () => boolean | undefined
  /** QA seam; production reads the primed persona asset. */
  readonly loadPersona?: () => string
  /** QA seam; production awaits the primed `#omo-task-runtime` load. */
  readonly loadTaskRuntime?: () => Promise<StarterTaskRuntime>
  /** QA seam mirroring the facts runner: replaces the child session construction. */
  readonly createSession?: CreateChildSession
  /** QA seam: replaces the in-process runner entirely. */
  readonly createRunner?: (options: { readonly createSession?: CreateChildSession }) => InProcessRunnerLike
  /** Records a refused candidate the starter stepped past; nothing user-facing. */
  readonly logger?: ComponentLogger
}

type StarterTaskRuntime = Pick<
  KibitzerTaskRuntime,
  "createInProcessJudgeRunner" | "findModelReference" | "isModelUnavailableStart"
>

/**
 * The production `startChild` port of the sidecar: resolves the pinned category against the live
 * registry snapshot, reads the persona, builds the spec and starts ONE in-process child whose first
 * turn is the given prompt. Every refusal is a typed {@link KibitzerSidecarStartError}.
 */
export function createKibitzerSidecarChildStarter(
  options: KibitzerSidecarChildStarterOptions,
): (input: KibitzerSidecarChildInput) => Promise<ChildHandle> {
  const refusedModels = new Set<string>()
  return async (input) => {
    const registry = options.modelRegistry()
    const projectTrusted = options.projectTrusted?.()
    const resolution = resolveKibitzerSidecarModel({
      ...(options.category === undefined ? {} : { category: options.category }),
      config: options.loadConfig(),
      registry,
      sessionModel: options.sessionModel?.(),
    })
    if (resolution.kind === "unavailable") {
      throw new KibitzerSidecarStartError(
        resolution.cause,
        `Kibitzer sidecar model unavailable: ${resolution.category} (${resolution.cause})`,
        {
          category: resolution.category,
          ...(resolution.missingProviders === undefined ? {} : { missingProviders: resolution.missingProviders }),
        },
      )
    }
    let systemPrompt: string
    try {
      systemPrompt = (options.loadPersona ?? loadKibitzerPersona)()
    } catch (error) {
      throw new KibitzerSidecarStartError(
        "persona_unavailable",
        `${PERSONA_ASSET_FILENAMES.kibitzer}: ${describe(error)}`,
        { cause: error },
      )
    }
    let runtime: StarterTaskRuntime | undefined
    if (options.createRunner === undefined) {
      try {
        runtime = await (options.loadTaskRuntime ?? loadKibitzerTaskRuntime)()
      } catch (error) {
        throw new KibitzerSidecarStartError("runtime_unavailable", describe(error), { cause: error })
      }
    }
    const runnerOptions = options.createSession === undefined ? {} : { createSession: options.createSession }
    const runner = options.createRunner?.(runnerOptions) ?? runtime?.createInProcessJudgeRunner(runnerOptions)
    if (runner === undefined)
      throw new KibitzerSidecarStartError("runtime_unavailable", "no in-process runner available")
    let lastError: unknown
    for (const candidate of kibitzerStartLadder(resolution, refusedModels)) {
      const spec = buildKibitzerSidecarSpec({
        sessionId: input.sessionId,
        generation: input.generation,
        cwd: options.cwd,
        sessionDir: options.sessionDir,
        agentDir: options.agentDir(),
        ...(projectTrusted === undefined ? {} : { projectTrusted }),
        modelRegistry: registry,
        model:
          registry === undefined || runtime === undefined
            ? undefined
            : runtime.findModelReference(registry, candidate.model),
        chain: candidate.chain,
        ...(candidate.thinking === undefined ? {} : { thinkingLevel: candidate.thinking }),
        systemPrompt,
        tools: input.tools,
        prompt: input.prompt,
      })
      try {
        const child = await runner.start(spec)
        if (resolution.sessionModelFor !== undefined)
          options.onSessionModel?.({ ...resolution.sessionModelFor, model: candidate.model })
        return child
      } catch (error) {
        lastError = error
        if (runtime?.isModelUnavailableStart(error) !== true) break
        refusedModels.add(candidate.model)
        options.logger?.warn(
          "omo-senpi kibitzer start refused the pinned model; trying the next recall category candidate",
          {
            model: candidate.model,
            category: resolution.category,
            error: describe(error),
          },
        )
      }
    }
    throw new KibitzerSidecarStartError("session_create_failed", describe(lastError), { cause: lastError })
  }
}
