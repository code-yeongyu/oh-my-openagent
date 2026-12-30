import type { ModelRequirement } from "../../../shared/model-requirements"

export function formatModelWithVariant(model: string, variant?: string): string {
  return variant ? `${model} (${variant})` : model
}

export function getBuiltinVariant(requirement: ModelRequirement): string | undefined {
  return requirement.fallbackChain[0]?.variant ?? requirement.variant
}
