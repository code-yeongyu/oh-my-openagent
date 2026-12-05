import { getModelCapabilities, type ModelCapabilities, type RegistryModelCapabilities } from "@oh-my-opencode/model-core"

/** The engine's own answer to "which thinking levels does this model accept" (senpi `getSupportedThinkingLevels`). */
export type SenpiThinkingLevelsReader = (model: object) => readonly string[]

function numberField(record: object, key: "contextWindow" | "maxTokens"): number | undefined {
  const value: unknown = Reflect.get(record, key)
  return typeof value === "number" ? value : undefined
}

function stringField(record: object, key: "provider" | "id"): string | undefined {
  const value: unknown = Reflect.get(record, key)
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * The capability fields a senpi registry model (an entry of `registry.getAvailable()` or `find()`)
 * states about itself. Levels come only from the engine's own reader, never re-derived here.
 */
export function registryModelCapabilities(
  model: object,
  readThinkingLevels?: SenpiThinkingLevelsReader,
): RegistryModelCapabilities {
  const contextWindow = numberField(model, "contextWindow")
  const maxOutputTokens = numberField(model, "maxTokens")
  const reasoning: unknown = Reflect.get(model, "reasoning")
  const thinkingLevels = readThinkingLevels?.(model)
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(typeof reasoning === "boolean" ? { reasoning } : {}),
    ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
  }
}

/**
 * Capabilities of a senpi registry model with the registry as the first source. Undefined for a value
 * that is not a registry model (no provider or id).
 */
export function senpiModelCapabilities(
  model: unknown,
  readThinkingLevels?: SenpiThinkingLevelsReader,
): ModelCapabilities | undefined {
  if (typeof model !== "object" || model === null) return undefined
  const providerID = stringField(model, "provider")
  const modelID = stringField(model, "id")
  if (providerID === undefined || modelID === undefined) return undefined
  return getModelCapabilities({
    providerID,
    modelID,
    registryModel: registryModelCapabilities(model, readThinkingLevels),
  })
}
