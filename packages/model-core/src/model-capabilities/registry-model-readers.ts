import type { RegistryModelCapabilities } from "./types"

export type RegistryModelReading = {
  readonly present: boolean
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly reasoning?: boolean
  readonly reasoningEfforts?: string[]
}

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * The registry model's fields as capability values. A level list maps the engine's `off` to omo's
 * `none`; an empty list says nothing, so the next source answers.
 */
export function readRegistryModel(registry: RegistryModelCapabilities | undefined): RegistryModelReading {
  if (registry === undefined) return { present: false }
  const contextWindow = positiveInteger(registry.contextWindow)
  const maxOutputTokens = positiveInteger(registry.maxOutputTokens)
  const reasoningEfforts =
    registry.thinkingLevels !== undefined && registry.thinkingLevels.length > 0
      ? registry.thinkingLevels.map((level) => (level === "off" ? "none" : level))
      : undefined
  return {
    present:
      contextWindow !== undefined ||
      maxOutputTokens !== undefined ||
      registry.reasoning !== undefined ||
      reasoningEfforts !== undefined,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(registry.reasoning !== undefined ? { reasoning: registry.reasoning } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
  }
}
