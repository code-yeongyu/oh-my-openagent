import {
  allowedProvidersRefusal,
  canonicalCategoryName,
  createModelDistributor,
  disallowedProvider,
  isExcludedModel,
  isProviderAllowed,
  type ModelDistributor,
  type OmoConfig,
} from "@oh-my-opencode/omo-config-core"

import { inheritParentFastMode, type ResolveParentServiceTier } from "./fast-mode-inheritance"
import { NO_REGISTRY_MESSAGE, resolveExplicitPin, type ResolveDefaultRoute } from "./planner-explicit-pin"
import { agentModelFailureText, categoryModelFailureText } from "./model-error-text"
import {
  resolveAgent,
  resolveCategory,
  type AgentDefinition,
  type ChildPlanner,
  type ExplicitPinRuntime,
  type PlanResolution,
  type ResolvedAgentResult,
  type SenpiModelPort,
  type SenpiModelRegistryPort,
  splitModelDecorators,
  withinAllowedProviders,
} from "@oh-my-opencode/senpi-task"

type ResolvedPlan = Extract<PlanResolution, { readonly kind: "resolved" }>["plan"]
type ResolvedModelMetadata = NonNullable<ResolvedPlan["resolved_model"]>

// The live senpi model registry surface the planner needs. ExtensionContext.modelRegistry satisfies
// it structurally; a fake with getAvailable/find satisfies it in tests. `modelRuntime` rides along
// on the concrete registry: explicit pins resolve through senpi's own `resolveCliModel`, which
// needs the runtime's catalog, so a registry without one can only offer exact-id `find` matching.
export type TaskModelRegistry = SenpiModelRegistryPort<SenpiModelPort> & {
  readonly modelRuntime?: ExplicitPinRuntime
}

export type ResolveModelRegistry = () => TaskModelRegistry | undefined

export type { ResolveDefaultRoute } from "./planner-explicit-pin"

// A ChildPlanner that can be handed the config snapshot to plan against, so a caller that reads the
// live config for the same plan (the generation observer) observes exactly what the planner used.
export type ConfigScopedChildPlanner = (spec: Parameters<ChildPlanner>[0], omoConfig?: OmoConfig) => PlanResolution

// The category-and-agent resolving ChildPlanner the manager consumes. Resolution order:
// 1. a subagent_type naming a known agent wins: an explicit `model` pin is parsed ONCE with
//    senpi's own resolver and must resolve against the live registry, or the spawn fails typed
//    (#9722); otherwise the agent's model chain resolves against the live registry and a missing
//    registry fails closed as model_unavailable. A subagent_type naming no enabled agent is a
//    typed unknown_target error - never a category lookup of the same string (#8348).
// 2. an explicit `model` alone is the same parsed pin: canonical provider/model_id plus thinking
//    level, resolved or failed.
// 3. a category resolves against omo.json + the registry.
// Whatever path resolved, the plan then inherits the parent's effective execution tier
// (fast-mode-inheritance.ts) so a fast parent never delegates to a standard-tier child.
export function createTaskChildPlanner(
  omoConfig: OmoConfig | (() => OmoConfig),
  agents: Readonly<Record<string, AgentDefinition>>,
  resolveRegistry: ResolveModelRegistry,
  resolveParentServiceTier: ResolveParentServiceTier = () => undefined,
  resolveDefaultRoute?: ResolveDefaultRoute,
): ConfigScopedChildPlanner {
  const distributeModels = createModelDistributor()
  const availableAgents = listAvailableAgents(agents)
  const planChild = (
    spec: Parameters<ChildPlanner>[0],
    liveConfig: OmoConfig,
    resolveRegistry: ResolveModelRegistry,
  ): PlanResolution => {
    if (spec.subagent_type !== undefined) {
      const agentResolution = resolveAgentTarget(
        spec.subagent_type,
        spec.model,
        agents,
        resolveRegistry,
        liveConfig,
        distributeModels,
        resolveDefaultRoute,
      )
      return (
        agentResolution ?? unresolvableAgentTarget(spec.subagent_type, availableAgents, resolveRegistry, liveConfig)
      )
    }

    if (spec.model !== undefined && spec.model.length > 0) {
      const pin = resolveExplicitPin(spec.model, resolveRegistry, resolveDefaultRoute, liveConfig.exclude_models)
      if (pin.kind !== "resolved") return { kind: "error", error: pin.error }
      // A workpool agent may pin a model on a category: the pin replaces its model, never its denials. As in
      // resolveCategory, a retired name means its replacement unless the user configured that very name.
      const pinnedCategory =
        spec.category === undefined
          ? undefined
          : (liveConfig.categories?.[spec.category] ?? liveConfig.categories?.[canonicalCategoryName(spec.category)])
      return {
        kind: "resolved",
        plan: {
          model: pin.canonical,
          resolved_model: pin.metadata,
          ...(pin.thinkingLevel === undefined ? {} : { variant: pin.thinkingLevel }),
          ...categoryDenial(pinnedCategory?.tools),
        },
      }
    }

    const categoryName = spec.category
    if (categoryName === undefined) {
      return {
        kind: "error",
        error: { code: "invalid_target", message: "A task requires a category, subagent_type, or model." },
      }
    }

    const registry = resolveRegistry()
    if (registry === undefined) {
      return {
        kind: "error",
        error: { code: "model_unavailable", message: NO_REGISTRY_MESSAGE },
      }
    }

    const resolution = resolveCategory(categoryName, liveConfig, registry, { distributeModels })
    const plan = toPlanResolution(categoryName, resolution, availableAgents)
    // Q's standing model rule: a chain ends in a typed failure that names each model, so the parent
    // reads the whole chain and the fix instead of retrying a dead binding. No substitution happens.
    if (plan.kind === "error" && plan.error.code === "model_unavailable") {
      const message = categoryModelFailureText(
        plan.error,
        liveConfig,
        resolution.kind === "model_unavailable" ? resolution.category : undefined,
      )
      if (message !== undefined) return { kind: "error", error: { ...plan.error, message } }
    }
    return plan
  }
  return (spec, planConfig): PlanResolution => {
    // Mid-session omo.json(c) edits must reach new plans: resolve the config per plan instead of
    // closing over the composition-time snapshot (a stale object silently pins old category models).
    const liveConfig = planConfig ?? (typeof omoConfig === "function" ? omoConfig() : omoConfig)
    const allowed = liveConfig.task?.allowedProviders
    if (allowed !== undefined) return planWithinAllowedProviders(spec, liveConfig, allowed)
    const resolution = planChild(spec, liveConfig, resolveRegistry)
    if (resolution.kind !== "resolved") return resolution
    const fast = inheritParentFastMode(resolution.plan, resolveRegistry(), resolveParentServiceTier())
    // The -fast sibling is a different model: exclude_models can keep it out while the planned one runs.
    return { kind: "resolved", plan: isExcludedModel(fast.model, liveConfig.exclude_models) ? resolution.plan : fast }
  }

  // omo#10378: task.allowedProviders, fail closed on every route. Chains resolve against the registry as the allowlist
  // leaves it, so a category or agent walks past an unlisted provider to a listed one; an explicit model (a pin on its
  // own or on a subagent) resolves as written and is refused when its provider is unlisted. When nothing listed is
  // left, the route the child would otherwise have taken is resolved once more to name it in the refusal. Fallbacks
  // and the fast sibling are held to the same list.
  function planWithinAllowedProviders(
    spec: Parameters<ChildPlanner>[0],
    liveConfig: OmoConfig,
    allowed: readonly string[],
  ): PlanResolution {
    const refuse = (model: string): PlanResolution => ({
      kind: "error",
      error: { code: "model_unavailable", message: allowedProvidersRefusal(model, allowed) },
    })
    const allowedRegistry: ResolveModelRegistry = () => {
      const registry = resolveRegistry()
      if (registry === undefined) return undefined
      const filtered = withinAllowedProviders(registry, allowed)
      return registry.modelRuntime === undefined ? filtered : { ...filtered, modelRuntime: registry.modelRuntime }
    }
    const resolution = planChild(spec, liveConfig, allowedRegistry)
    if (resolution.kind !== "resolved") {
      if (resolution.error.code !== "model_unavailable") return resolution
      const unrestricted = planChild(spec, liveConfig, resolveRegistry)
      return unrestricted.kind === "resolved" && !isProviderAllowed(baseModel(unrestricted.plan.model), allowed)
        ? refuse(baseModel(unrestricted.plan.model))
        : resolution
    }
    if (disallowedProvider(baseModel(resolution.plan.model), allowed) !== undefined)
      return refuse(baseModel(resolution.plan.model))
    const plan = withAllowedFallbacks(resolution.plan, allowed)
    const fast = inheritParentFastMode(plan, resolveRegistry(), resolveParentServiceTier())
    const fastAllowed =
      !isExcludedModel(fast.model, liveConfig.exclude_models) && isProviderAllowed(baseModel(fast.model), allowed)
    return { kind: "resolved", plan: fastAllowed ? fast : plan }
  }
}

const baseModel = (model: string): string => splitModelDecorators(model).base

function withAllowedFallbacks(plan: ResolvedPlan, allowed: readonly string[]): ResolvedPlan {
  if (plan.fallback_models === undefined) return plan
  return {
    ...plan,
    fallback_models: plan.fallback_models.filter((model) =>
      isProviderAllowed(`${model.provider}/${model.model_id}`, allowed),
    ),
  }
}

// Agent-first target handling. `undefined` means "this name is no enabled agent" - unknown or
// disabled alike, with or without an explicit model, so a disabled agent can never be revived by a
// call-site model. The caller turns that into a typed error; it is never a category lookup.
function resolveAgentTarget(
  agentName: string,
  explicitModel: string | undefined,
  agents: Readonly<Record<string, AgentDefinition>>,
  resolveRegistry: ResolveModelRegistry,
  omoConfig: OmoConfig,
  distributeModels: ModelDistributor,
  resolveDefaultRoute?: ResolveDefaultRoute,
): PlanResolution | undefined {
  if (explicitModel !== undefined && explicitModel.length > 0) {
    const resolution = resolveAgent(agentName, agents, undefined, { modelOverride: explicitModel })
    if (resolution.kind !== "resolved") return undefined
    const pin = resolveExplicitPin(explicitModel, resolveRegistry, resolveDefaultRoute, omoConfig.exclude_models)
    if (pin.kind !== "resolved") return { kind: "error", error: pin.error }
    return { kind: "resolved", plan: toAgentPlan(resolution, pin.metadata, pin.canonical) }
  }

  const registry = resolveRegistry()
  const resolution = resolveAgent(agentName, agents, registry, { omoConfig, distributeModels })
  if (resolution.kind === "resolved") {
    return { kind: "resolved", plan: toAgentPlan(resolution, undefined) }
  }
  if (resolution.kind === "model_unavailable") {
    if (registry === undefined) {
      return { kind: "error", error: { code: "model_unavailable", message: NO_REGISTRY_MESSAGE } }
    }
    return {
      kind: "error",
      error: {
        code: "model_unavailable",
        message: agentModelFailureText(agentName, resolution, agents),
        availableAgents: resolution.availableAgents,
        ...(resolution.attempted_chain !== undefined && { attempted_chain: resolution.attempted_chain }),
        ...(resolution.missing_providers !== undefined && { missing_providers: resolution.missing_providers }),
      },
    }
  }
  return undefined
}

// A subagent_type names an AGENT. When it names none, the caller is told so by name and pointed at
// the valid targets - and, when the string happens to be a category key, at the `category` field it
// meant. Falling through to a category lookup instead (the pre-#8348 behavior) silently handed the
// caller another family's model with no error and no warning.
function unresolvableAgentTarget(
  agentName: string,
  availableAgents: readonly string[],
  resolveRegistry: ResolveModelRegistry,
  omoConfig: OmoConfig,
): PlanResolution {
  const registry = resolveRegistry()
  const category = registry === undefined ? undefined : resolveCategory(agentName, omoConfig, registry)
  const categoryHint =
    category !== undefined && category.kind !== "not_found"
      ? ` "${agentName}" is a category, not an agent: use category="${agentName}" instead.`
      : ""
  return {
    kind: "error",
    error: {
      code: "unknown_target",
      message: `Subagent type "${agentName}" is not an available agent.${categoryHint}`,
      availableAgents,
      ...(category !== undefined ? { availableCategories: category.availableCategories } : {}),
    },
  }
}

function toAgentPlan(
  resolution: ResolvedAgentResult,
  explicitModel: ResolvedModelMetadata | undefined,
  canonicalModel?: string,
): ResolvedPlan {
  const resolvedModel = resolution.resolved_model ?? explicitModel
  // Identical precedence to the category path below: reasoning outranks reasoningEffort outranks
  // variant, and whichever is chosen becomes the child's thinking level through asSenpiThinkingLevel.
  const appliedVariant = resolvedModel?.reasoning ?? resolvedModel?.reasoning_effort ?? resolvedModel?.variant
  return {
    model: canonicalModel ?? resolution.model,
    ...(resolution.requested_model !== undefined ? { requested_model: resolution.requested_model } : {}),
    ...(resolution.fallback_models !== undefined ? { fallback_models: resolution.fallback_models } : {}),
    ...(resolvedModel !== undefined ? { resolved_model: resolvedModel } : {}),
    ...(appliedVariant !== undefined ? { variant: appliedVariant } : {}),
    agentType: resolution.agentType,
    ...(resolution.instructions !== undefined ? { instructions: resolution.instructions } : {}),
    ...(resolution.toolAllowlist !== undefined ? { toolAllowlist: resolution.toolAllowlist } : {}),
    // The denylist must travel too: it becomes the record's tool_deny -> ChildSpec.toolDenylist ->
    // senpi excludeTools, and a deny-only agent is otherwise invisible to every policy check.
    ...(resolution.toolDenylist !== undefined ? { toolDenylist: resolution.toolDenylist } : {}),
    ...(resolution.agentExecutionMode !== undefined ? { agentExecutionMode: resolution.agentExecutionMode } : {}),
    ...(resolution.allowedSubagents !== undefined ? { allowedSubagents: resolution.allowedSubagents } : {}),
    ...(resolution.maxDepth !== undefined ? { maxDepth: resolution.maxDepth } : {}),
  }
}

function listAvailableAgents(agents: Readonly<Record<string, AgentDefinition>>): readonly string[] {
  return Object.entries(agents)
    .filter(([, definition]) => definition.disable !== true)
    .map(([name]) => name)
    .sort()
}

// Only `false` is a rule: read as an allowlist, `true` would strip every tool the category does not name.
function categoryDenial(tools: Readonly<Record<string, boolean>> | undefined): Pick<ResolvedPlan, "toolDenylist"> {
  const toolDenylist = Object.entries(tools ?? {})
    .filter(([, enabled]) => !enabled)
    .map(([name]) => name)
  return toolDenylist.length > 0 ? { toolDenylist } : {}
}

function toPlanResolution(
  categoryName: string,
  resolution: ReturnType<typeof resolveCategory<SenpiModelPort>>,
  availableAgents: readonly string[],
): PlanResolution {
  if (resolution.kind === "resolved") {
    const appliedVariant = resolution.spec.reasoning ?? resolution.spec.reasoningEffort ?? resolution.spec.variant
    return {
      kind: "resolved",
      plan: {
        model: `${resolution.spec.provider}/${resolution.spec.modelId}`,
        ...(resolution.spec.requested_model !== undefined ? { requested_model: resolution.spec.requested_model } : {}),
        ...(resolution.spec.fallback_models !== undefined ? { fallback_models: resolution.spec.fallback_models } : {}),
        resolved_model: {
          source: "category",
          provider: resolution.spec.provider,
          model_id: resolution.spec.modelId,
          display: resolution.spec.displayName ?? `${resolution.spec.provider}/${resolution.spec.modelId}`,
          ...(resolution.spec.variant !== undefined ? { variant: resolution.spec.variant } : {}),
          ...(resolution.spec.reasoningEffort !== undefined
            ? { reasoning_effort: resolution.spec.reasoningEffort }
            : {}),
          ...(resolution.spec.reasoning !== undefined ? { reasoning: resolution.spec.reasoning } : {}),
        },
        ...(appliedVariant !== undefined ? { variant: appliedVariant } : {}),
        category: resolution.category,
        ...categoryDenial(resolution.spec.tools),
        ...(resolution.spec.prompt_append !== undefined && { promptAppend: resolution.spec.prompt_append }),
      },
    }
  }
  if (resolution.kind === "disabled") {
    return {
      kind: "error",
      error: {
        code: "category_disabled",
        message: resolution.reason,
        availableCategories: resolution.availableCategories,
      },
    }
  }
  if (resolution.kind === "not_found") {
    return {
      kind: "error",
      error: {
        code: "unknown_target",
        message: `Category "${categoryName}" not found.`,
        availableAgents,
        availableCategories: resolution.availableCategories,
      },
    }
  }
  return {
    kind: "error",
    error: {
      code: "model_unavailable",
      message: `No available model for category "${categoryName}" (attempted ${resolution.attemptedModel ?? "none"}).`,
      availableCategories: resolution.availableCategories,
      // Dead-chain detail rides the error so the warning layer can surface it without re-resolving.
      category: categoryName,
      ...(resolution.attempted_chain !== undefined && { attempted_chain: resolution.attempted_chain }),
      ...(resolution.missing_providers !== undefined && { missing_providers: resolution.missing_providers }),
      ...(resolution.unlisted_provider_model !== undefined && {
        unlisted_provider_model: resolution.unlisted_provider_model,
      }),
    },
  }
}
