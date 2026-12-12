import { resolveModelForDelegateTask, type DelegateFallbackEntry } from "@oh-my-opencode/delegate-core"
import type { OmoConfig } from "@oh-my-opencode/omo-config-core"

import type { ModelSelectionSource, SenpiModelPort, SenpiModelRegistryPort } from "../category"
import { isGemini4FamilyModel } from "../category/gemini-models"
import { missingChainProviders } from "../category/chain-diagnostics"
import { firstCategoryDefaultModel, resolveAgentCategoryModel } from "./resolve-agent-categories"
import { buildRuntimeModelChain, chainRungCandidates } from "../model-chain"
import { withoutExcludedModels } from "../model-exclusion"
import type { ResolvedModelRecord } from "../state"
import { agentModelCandidates, type AgentModelCandidate } from "./agent-model-entry"
import { findExactAgentModel, parseAvailableAgentModels, type ParsedAgentModel } from "./agent-model-registry"
import { agentPersona } from "./agent-persona"
import { BUILTIN_AGENTS } from "./builtin"
import { AGENT_FALLBACK_CHAINS } from "./builtin/fallback-chains"
import { canonicalAgentName } from "./builtin/legacy-agent-names"
import type { AgentDefinition } from "./types"

export type ResolveAgentOptions = {
  readonly modelOverride?: string
  readonly omoConfig?: OmoConfig
  readonly distributeModels?: import("@oh-my-opencode/omo-config-core").ModelDistributor
}

export type AgentPersona = {
  readonly agentType: string
  readonly instructions?: string
  readonly toolAllowlist?: readonly string[]
  // The definition's disallowedTools, carried so the record's tool_deny -> ChildSpec.toolDenylist
  // -> senpi excludeTools chain can actually deny (previously dropped here, leaking denied tools).
  readonly toolDenylist?: readonly string[]
  readonly agentExecutionMode?: "in-process" | "process"
  readonly allowedSubagents?: readonly string[]
  readonly maxDepth?: number
}

export type ResolvedAgentResult = AgentPersona & {
  readonly kind: "resolved"
  readonly agent: string
  readonly model: string
  /** `user` when the model came from omo.json (the agent's own model/models, a user category it runs through) or a call-site pin. */
  readonly modelSource: ModelSelectionSource
  readonly requested_model?: ResolvedModelRecord
  readonly fallback_models?: readonly ResolvedModelRecord[]
  readonly resolved_model?: ResolvedModelRecord
  readonly availableAgents: readonly string[]
}

export type AgentNotFoundResult = {
  readonly kind: "not_found"
  readonly agent: string
  readonly availableAgents: readonly string[]
}

export type AgentModelUnavailableResult = {
  readonly kind: "model_unavailable"
  readonly agent: string
  readonly attemptedModel: string | undefined
  readonly availableAgents: readonly string[]
  // The builtin chain this machine could not serve, and the chain providers it has not connected:
  // carried so the spawn refusal can name every model instead of one "attempted" id.
  readonly attempted_chain?: readonly DelegateFallbackEntry[]
  readonly missing_providers?: readonly string[]
}

export type AgentResolutionResult = ResolvedAgentResult | AgentNotFoundResult | AgentModelUnavailableResult

type AgentResolutionContext = {
  readonly name: string
  readonly persona: AgentPersona
  readonly availableAgents: readonly string[]
}

export function resolveAgent<TModel extends SenpiModelPort>(
  requestedName: string,
  agents: Readonly<Record<string, AgentDefinition>>,
  liveRegistry: SenpiModelRegistryPort<TModel> | undefined,
  options: ResolveAgentOptions = {},
): AgentResolutionResult {
  const registry =
    liveRegistry === undefined ? undefined : withoutExcludedModels(liveRegistry, options.omoConfig?.exclude_models)
  const name = canonicalAgentName(requestedName.trim())
  const availableAgents = Object.entries(agents)
    .filter(([, definition]) => definition.disable !== true)
    .map(([agentName]) => agentName)
    .sort()
  const definition = Object.hasOwn(agents, name) ? agents[name] : undefined
  if (definition === undefined || definition.disable === true) {
    return { kind: "not_found", agent: name, availableAgents }
  }

  const persona = agentPersona(name, definition)
  const context: AgentResolutionContext = { name, persona, availableAgents }
  if (options.modelOverride !== undefined) {
    return {
      kind: "resolved",
      agent: name,
      model: options.modelOverride,
      modelSource: "user",
      availableAgents,
      ...withGeminiBuiltinAgentGuardrails(name, persona, options.modelOverride),
    }
  }

  const fallbackChain = Object.hasOwn(AGENT_FALLBACK_CHAINS, name) ? AGENT_FALLBACK_CHAINS[name] : undefined
  if (registry === undefined) {
    const fallbackHead = fallbackChain?.[0]
    const fallbackProvider = fallbackHead?.providers[0]
    const attemptedModel =
      definition.model ??
      firstConfiguredModel(definition) ??
      firstCategoryDefaultModel(definition.categories, options.omoConfig) ??
      (fallbackHead !== undefined && fallbackProvider !== undefined
        ? `${fallbackProvider}/${fallbackHead.model}`
        : undefined)
    return {
      kind: "model_unavailable",
      agent: name,
      attemptedModel,
      availableAgents,
      ...(fallbackChain !== undefined ? { attempted_chain: fallbackChain } : {}),
    }
  }

  // `find` answers from the whole catalog, so a configured model the machine has no credentials for
  // still resolves and the child dies on the first provider call. Gate every candidate on the
  // auth-filtered available set so `models[]` and the builtin chain can actually take over. An
  // unparseable available set keeps the find-only behavior rather than failing every resolution.
  const availableModels = parseAvailableAgentModels(registry.getAvailable())
  let attemptedModel: string | undefined
  const configuredTuning = {
    ...(definition.variant === undefined ? {} : { variant: definition.variant }),
    ...(definition.reasoningEffort === undefined ? {} : { reasoningEffort: definition.reasoningEffort }),
  }
  const configuredModels = agentModelCandidates(
    definition.models_distribution === "round_robin" && definition.models?.length ? undefined : definition.model,
    definition.models,
    configuredTuning,
  )
  const directModels =
    definition.models?.length && options.distributeModels
      ? options.distributeModels(`agent:${name}`, configuredModels, definition.models_distribution)
      : configuredModels
  // Who chose the direct model, read from the definition this spawn resolves rather than from a config
  // read at another time: a builtin agent still on its own builtin model/models is omo's, anything
  // else (an omo.json override, an omo.json-only agent) is the user's.
  const builtin = Object.hasOwn(BUILTIN_AGENTS, name) ? BUILTIN_AGENTS[name] : undefined
  const directSource: ModelSelectionSource =
    builtin !== undefined && definition.model === builtin.model && definition.models === builtin.models
      ? "builtin"
      : "user"
  for (const candidate of directModels) {
    attemptedModel = candidate.model
    const found = findExactAgentModel(candidate.model, registry)
    if (found === undefined) continue
    if (availableModels !== undefined && !availableModels.includes(`${found.provider}/${found.modelId}`)) continue
    return resolvedAgent(
      context,
      found,
      directSource,
      candidate.variant,
      candidate.reasoningEffort,
      buildRuntimeModelChain({
        candidates: directModels,
        selectedModel: candidate.model,
        ...(availableModels !== undefined ? { availableModels: new Set(availableModels) } : {}),
        source: "agent",
      }),
    )
  }

  if (definition.categories !== undefined) {
    const selection = resolveAgentCategoryModel({
      categories: definition.categories,
      omoConfig: options.omoConfig ?? {},
      registry,
      configuredTuning,
      distributeModels: options.distributeModels,
    })
    if (selection !== undefined) {
      return resolvedAgent(
        context,
        { provider: selection.provider, modelId: selection.modelId },
        selection.source,
        selection.variant,
        selection.reasoningEffort,
        {
          ...(selection.requested_model !== undefined ? { requested_model: selection.requested_model } : {}),
          ...(selection.fallback_models !== undefined ? { fallback_models: selection.fallback_models } : {}),
        },
      )
    }
    attemptedModel = attemptedModel ?? firstCategoryDefaultModel(definition.categories, options.omoConfig)
  }

  if (availableModels !== undefined && fallbackChain !== undefined) {
    const resolution = resolveModelForDelegateTask(
      { fallbackChain, availableModels: new Set(availableModels) },
      {
        connectedProviders: null,
        hasProviderModelsCache: true,
        hasConnectedProvidersCache: true,
      },
    )
    if (resolution !== undefined && !("skipped" in resolution)) {
      attemptedModel = resolution.model
      const found = findExactAgentModel(resolution.model, registry)
      if (found !== undefined) {
        // A builtin chain rung carries its own variant, but an agent that configured tuning without
        // naming a model still resolves here, so the configured values must win over the rung's.
        const availableModelSet = new Set(availableModels)
        return resolvedAgent(
          context,
          found,
          "builtin",
          configuredTuning.variant ?? resolution.variant,
          configuredTuning.reasoningEffort,
          buildRuntimeModelChain({
            candidates: chainRungCandidates({
              chain: fallbackChain,
              selectedModel: resolution.model,
              ...(resolution.fallbackEntry !== undefined ? { selectedRungEntry: resolution.fallbackEntry } : {}),
              availableModels: availableModelSet,
            }),
            selectedModel: resolution.model,
            availableModels: availableModelSet,
            source: "agent",
          }),
        )
      }
    }
  }

  return {
    kind: "model_unavailable",
    agent: name,
    attemptedModel,
    availableAgents,
    ...(fallbackChain !== undefined && availableModels !== undefined
      ? { attempted_chain: fallbackChain, missing_providers: missingChainProviders(fallbackChain, availableModels) }
      : {}),
  }
}

function firstConfiguredModel(definition: AgentDefinition): string | undefined {
  const entry = definition.models?.[0]
  if (entry === undefined) return undefined
  return typeof entry === "string" ? entry : entry.model
}

function resolvedAgent(
  context: AgentResolutionContext,
  model: ParsedAgentModel,
  modelSource: ModelSelectionSource,
  variant?: string,
  reasoningEffort?: AgentModelCandidate["reasoningEffort"],
  runtimeModelChain: {
    readonly requested_model?: ResolvedModelRecord
    readonly fallback_models?: readonly ResolvedModelRecord[]
  } = {},
): ResolvedAgentResult {
  const display = `${model.provider}/${model.modelId}`
  return {
    kind: "resolved",
    agent: context.name,
    model: display,
    modelSource,
    ...runtimeModelChain,
    resolved_model: {
      source: "agent",
      provider: model.provider,
      model_id: model.modelId,
      display,
      ...(variant !== undefined ? { variant } : {}),
      ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
      ...((reasoningEffort ?? variant) !== undefined ? { reasoning: reasoningEffort ?? variant } : {}),
    },
    availableAgents: context.availableAgents,
    ...withGeminiBuiltinAgentGuardrails(context.name, context.persona, display),
  }
}

const GEMINI_ROLE_GUARDRAILS: Readonly<Record<string, string>> = {
  explore:
    "Execute independent grep/find/read probes in parallel waves (cap at 2 broad search waves unless a genuinely new symbol emerges). Strict read-only: never modify files, and cite verified workspace-relative `path:line` evidence for every finding.",
  librarian:
    "Batch independent docs, source, and remote repository lookups in parallel. Strict read-only: never modify workspace files, distinguish versions explicitly, and ground every claim in inspected sources.",
  oracle:
    "Perform first-principles root-cause and architecture review strictly read-only without file edits. Test conclusions against concrete counter-cases and deliver one prioritized, evidence-backed recommendation.",
  plan:
    "Ground every proposed file path, symbol, and verification command in files read during this turn. Keep planning strictly read-only with clear dependencies and observable exit criteria.",
  "plan-consultant":
    "Identify hidden ambiguities and missing constraints from inspected repository files before concluding. Stay strictly read-only and deliver concrete, actionable clarifications.",
  metis:
    "Audit requirements, edge cases, and implicit assumptions from real codebase context. Stay strictly read-only with concrete risks and mitigations.",
  "plan-reviewer":
    "Verify every plan step, path reference, and verification criterion directly against on-disk files. Stay strictly read-only and report blocking gaps concisely.",
  momus:
    "Critically audit work plans for executable completeness and repository accuracy. Stay strictly read-only and name concrete blockers first.",
  "omo-native-code-reviewer":
    "Audit diffs directly against callers and tests before reporting findings ordered by severity. Stay strictly focused on verifiable code defects.",
  "omo-native-qa-executor":
    "Exercise real end-to-end checks on the target surface and report exact commands, inputs, and observed pass/fail outputs.",
  "omo-native-gate-reviewer":
    "Check every gate criterion against captured runtime/test evidence; never mark unverified checks as passing.",
}

function withGeminiBuiltinAgentGuardrails(name: string, persona: AgentPersona, modelId: string): AgentPersona {
  if (!isGemini4FamilyModel(modelId)) return persona
  const roleRule = Object.hasOwn(GEMINI_ROLE_GUARDRAILS, name) ? GEMINI_ROLE_GUARDRAILS[name] : undefined
  if (roleRule === undefined) return persona
  const guardrail = `<Gemini_Agent_Execution_Contract agent="${name}">
- ${roleRule}
- Format terminal reports with \`##\` headings only (never \`###\`+), workspace-relative inline code spans (\`path/file.ts\`), never \`file:///\` links, and concise tables or flat \`- \` lists.
</Gemini_Agent_Execution_Contract>`
  return {
    ...persona,
    instructions: persona.instructions ? `${persona.instructions}\n\n${guardrail}` : guardrail,
  }
}
