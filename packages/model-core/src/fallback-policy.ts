import type { FallbackEntry } from "./model-requirement-types"

/** Models/providers that must never be selected as an automatic fallback. */
export function isForbiddenFallbackReference(model: string, providers: readonly string[] = []): boolean {
  const normalizedModel = model.trim().toLowerCase()
  return (
    /\bgpt-6(?:\.[0-9]+)?-astra(?:[-:/\s]|$)/.test(normalizedModel) ||
    providers.some((provider) => provider.trim().toLowerCase() === "kiro-kiru") ||
    normalizedModel.startsWith("kiro-kiru/")
  )
}

export function filterAllowedFallbackEntries<T extends FallbackEntry>(entries: readonly T[]): T[] {
  return entries.filter((entry) => !isForbiddenFallbackReference(entry.model, entry.providers))
}

export function filterAllowedFallbackModelStrings(models: readonly string[]): string[] {
  return models.filter((model) => {
    const separator = model.indexOf("/")
    const provider = separator > 0 ? model.slice(0, separator) : ""
    const bareModel = separator > 0 ? model.slice(separator + 1) : model
    return !isForbiddenFallbackReference(bareModel, provider ? [provider] : [])
  })
}
