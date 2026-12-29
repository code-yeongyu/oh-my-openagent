import { AGENT_MODEL_REQUIREMENTS, CATEGORY_MODEL_REQUIREMENTS } from "../../../shared/model-requirements"
import { getModelCapabilities } from "../../../shared/model-capabilities"
import { resolveAgentVariant } from "../../../shared/agent-variant"
import { resolveCategoryExecution } from "../../../tools/delegate-task/category-resolver"
import type { CategoryResolutionResult } from "../../../tools/delegate-task/category-resolution-result"
import { CHECK_IDS, CHECK_NAMES } from "../framework/constants"
import type { CheckResult, DoctorIssue } from "../framework/types"
import { loadAvailableModelsFromCache } from "./model-resolution-cache"
import { loadOmoConfig } from "./model-resolution-config"
import { buildModelResolutionDetails } from "./model-resolution-details"
import { buildEffectiveResolution, getEffectiveModel } from "./model-resolution-effective-model"
import type {
  AgentResolutionInfo,
  CategoryResolutionInfo,
  ModelResolutionInfo,
  OmoConfig,
} from "./model-resolution-types"

export function parseProviderModel(value: string): { providerID: string; modelID: string } | null {
  const slashIndex = value.indexOf("/")
  if (slashIndex <= 0 || slashIndex === value.length - 1) {
    return null
  }

  return {
    providerID: value.slice(0, slashIndex),
    modelID: value.slice(slashIndex + 1),
  }
}

function attachCapabilityDiagnostics<T extends AgentResolutionInfo | CategoryResolutionInfo>(entry: T): T {
  const parsed = parseProviderModel(entry.effectiveModel)
  if (!parsed) {
    return entry
  }

  return {
    ...entry,
    capabilityDiagnostics: getModelCapabilities({
      providerID: parsed.providerID,
      modelID: parsed.modelID,
    }).diagnostics,
  }
}

export function getModelResolutionInfo(): ModelResolutionInfo {
  const agents: AgentResolutionInfo[] = Object.entries(AGENT_MODEL_REQUIREMENTS).map(([name, requirement]) =>
    attachCapabilityDiagnostics({
      name,
      requirement,
      effectiveModel: getEffectiveModel(requirement),
      effectiveResolution: buildEffectiveResolution(requirement),
    }),
  )

  const categories: CategoryResolutionInfo[] = Object.entries(CATEGORY_MODEL_REQUIREMENTS).map(([name, requirement]) =>
    attachCapabilityDiagnostics({
      name,
      requirement,
      effectiveModel: getEffectiveModel(requirement),
      effectiveResolution: buildEffectiveResolution(requirement),
    }),
  )

  return { agents, categories }
}

export function getModelResolutionInfoWithOverrides(
  config: OmoConfig,
  runtimeCategories: ReadonlyMap<string, CategoryResolutionResult> = new Map(),
): ModelResolutionInfo {
  const agents: AgentResolutionInfo[] = Object.entries(AGENT_MODEL_REQUIREMENTS).map(([name, requirement]) => {
    const userOverride = config.agents?.[name]?.model
    const userVariant = resolveAgentVariant(config, name)
    return attachCapabilityDiagnostics({
      name,
      requirement,
      userOverride,
      userVariant,
      effectiveModel: getEffectiveModel(requirement, userOverride),
      effectiveResolution: buildEffectiveResolution(requirement, userOverride),
    })
  })

  const categories: CategoryResolutionInfo[] = Object.entries(CATEGORY_MODEL_REQUIREMENTS).map(
    ([name, requirement]) => {
      const category = config.categories?.[name]
      const runtime = runtimeCategories.get(name)
      if (category?.disable || runtime?.error) {
        return {
          name,
          requirement,
          disabled: category?.disable,
          runtimeError: runtime?.error,
          effectiveModel: "",
          effectiveResolution: runtime?.error ?? "Disabled",
        }
      }
      const userOverride = runtime
        ? runtime.modelInfo?.type === "user-defined"
          ? runtime.actualModel
          : undefined
        : category?.model
      const userVariant = runtime
        ? (runtime.categoryModel?.reasoning ?? runtime.categoryModel?.variant)
        : category?.variant
      return attachCapabilityDiagnostics({
        name,
        requirement,
        userOverride,
        userVariant,
        effectiveModel: runtime?.actualModel ?? getEffectiveModel(requirement, userOverride),
        effectiveResolution: buildEffectiveResolution(requirement, userOverride),
      })
    },
  )

  return { agents, categories }
}

export function collectCapabilityResolutionIssues(info: ModelResolutionInfo): DoctorIssue[] {
  const issues: DoctorIssue[] = []
  const allEntries = [...info.agents, ...info.categories]
  const fallbackEntries = allEntries.filter((entry) => {
    const mode = entry.capabilityDiagnostics?.resolutionMode
    return mode === "unknown"
  })

  if (fallbackEntries.length === 0) {
    return issues
  }

  const summary = fallbackEntries
    .map(
      (entry) => `${entry.name}=${entry.effectiveModel} (${entry.capabilityDiagnostics?.resolutionMode ?? "unknown"})`,
    )
    .join(", ")

  issues.push({
    title: "Configured models rely on compatibility fallback",
    description: summary,
    severity: "warning",
    affects: fallbackEntries.map((entry) => entry.name),
  })

  return issues
}

export async function checkModels(): Promise<CheckResult> {
  const config = loadOmoConfig()
  const runtimeCategories = new Map<string, CategoryResolutionResult>()
  for (const category of Object.keys(CATEGORY_MODEL_REQUIREMENTS)) {
    const override = config.categories?.[category]
    if (!override || override.disable) continue
    const result = await resolveCategoryExecution(
      { category },
      { userCategories: config.categories, sisyphusJuniorModel: config.agents?.["sisyphus-junior"]?.model },
      undefined,
      undefined,
    )
    runtimeCategories.set(category, result)
  }
  const info = getModelResolutionInfoWithOverrides(config, runtimeCategories)
  const available = loadAvailableModelsFromCache()
  const issues: DoctorIssue[] = []

  if (!available.cacheExists) {
    issues.push({
      title: "Model cache not found",
      description: "OpenCode model cache is missing, so model availability cannot be validated.",
      fix: "Run: opencode models --refresh",
      severity: "warning",
      affects: ["model resolution"],
    })
  }

  issues.push(...collectCapabilityResolutionIssues(info))
  for (const category of info.categories) {
    if (!category.runtimeError) continue
    issues.push({
      title: `Cannot resolve category: ${category.name}`,
      description: category.runtimeError,
      severity: "warning",
      affects: [category.name],
    })
  }

  const overrideCount =
    info.agents.filter((agent) => Boolean(agent.userOverride)).length +
    info.categories.filter((category) => Boolean(category.userOverride)).length

  return {
    name: CHECK_NAMES[CHECK_IDS.MODELS],
    status: issues.length > 0 ? "warn" : "pass",
    message: `${info.agents.length} agents, ${info.categories.length} categories, ${overrideCount} override${overrideCount === 1 ? "" : "s"}`,
    details: buildModelResolutionDetails({ info, available }),
    issues,
  }
}

export const checkModelResolution = checkModels
