import { newestFamilyModelOnProvider } from "@oh-my-opencode/model-core"
import type { CategoryConfig } from "../../config/schema"
import type { BuiltinCategoryDefinition } from "./builtin-category-definition"
import { CATEGORY_MODEL_REQUIREMENTS } from "../../shared/model-requirements"
import { transformModelForProvider } from "../../shared/provider-model-id-transform"
import { GOOGLE_CATEGORIES } from "./google-categories"
import { OPENAI_CATEGORIES } from "./openai-categories"

const BUILTIN_CATEGORIES: BuiltinCategoryDefinition[] = [...GOOGLE_CATEGORIES, ...OPENAI_CATEGORIES]

function buildCategoryRecord<TValue>(
  selector: (definition: BuiltinCategoryDefinition) => TValue,
): Record<string, TValue> {
  return Object.fromEntries(BUILTIN_CATEGORIES.map((definition) => [definition.name, selector(definition)]))
}

export const DEFAULT_CATEGORIES: Record<string, CategoryConfig> = buildCategoryRecord((definition) => definition.config)

export const CATEGORY_PROMPT_APPENDS: Record<string, string> = buildCategoryRecord(
  (definition) => definition.promptAppend,
)

export const CATEGORY_DESCRIPTIONS: Record<string, string> = buildCategoryRecord((definition) => definition.description)

export const CATEGORY_CALLER_GUIDANCE: Record<string, string | undefined> = buildCategoryRecord(
  (definition) => definition.callerGuidance,
)

export const CATEGORY_PROMPT_APPEND_RESOLVERS: Record<string, (model: string | undefined) => string> =
  Object.fromEntries(
    BUILTIN_CATEGORIES.filter((definition) => definition.resolvePromptAppend !== undefined).map((definition) => [
      definition.name,
      definition.resolvePromptAppend!,
    ]),
  )

// Gate models mirrored from senpi-task's builtins.ts requiresModel plumbing: CATEGORY_MODEL_REQUIREMENTS
// (model-core) wins when it carries its own requiresModel; this record covers builtin categories whose
// gate is declared only on the definition. A gate lists every id that opens the category; one present
// id is enough. deep gates on the latest Astra alone
// (#14155), so a registry without a lane's exact model never falls through to an older or Fast model.
const BUILTIN_CATEGORY_REQUIRES_MODEL: Record<string, readonly string[]> = Object.fromEntries(
  BUILTIN_CATEGORIES.filter((definition) => definition.requiresModel !== undefined).map((definition) => [
    definition.name,
    typeof definition.requiresModel === "string" ? [definition.requiresModel] : definition.requiresModel!,
  ]),
)

export function builtinCategoryGateModels(
  categoryName: string,
  requirementGateModel: string | undefined,
): readonly string[] {
  if (requirementGateModel !== undefined) return [requirementGateModel]
  return BUILTIN_CATEGORY_REQUIRES_MODEL[categoryName] ?? []
}

// The live registry models (`provider/id`) through which a provider this gated category's chain lists
// serves a gate model, spelled exactly or as a newer GA member of the gate model's family (#16240, an
// anchored pattern); undefined for an ungated category. Builtin resolution sees only this set, because
// delegate-core matches a default or rung id by substring and would otherwise let `gpt-6.2-sol` select
// `gpt-6.2-sol-fast` (#14155).
export function categoryGateServedModels(
  categoryName: string,
  availableModels: ReadonlySet<string>,
): Set<string> | undefined {
  const requirement = CATEGORY_MODEL_REQUIREMENTS[categoryName]
  const gateModels = builtinCategoryGateModels(categoryName, requirement?.requiresModel)
  if (gateModels.length === 0) return undefined
  const chainProviders = requirement?.fallbackChain.flatMap((rung) => rung.providers) ?? []
  const primaryModel = DEFAULT_CATEGORIES[categoryName]?.model
  const separator = primaryModel?.indexOf('/') ?? -1
  const primaryProvider = separator > 0 ? primaryModel?.slice(0, separator) : undefined
  const primaryAliases =
    primaryProvider === "openai" || primaryProvider === "chatgpt-subscription"
      ? ["openai", "chatgpt-subscription"]
      : primaryProvider === undefined
        ? []
        : [primaryProvider]
  const providers = [...chainProviders, ...primaryAliases]
  return new Set(
    gateModels.flatMap((gateModel) =>
      providers.flatMap((provider) =>
        [
          `${provider}/${gateModel}`,
          `${provider}/${transformModelForProvider(provider, gateModel)}`,
          newestFamilyModelOnProvider(gateModel, provider, availableModels),
        ].filter((id): id is string => id !== null && availableModels.has(id)),
      ),
    ),
  )
}
