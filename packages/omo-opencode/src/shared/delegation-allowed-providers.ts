import { allowedProvidersRefusal, disallowedProvider, isProviderAllowed } from "@oh-my-opencode/omo-config-core"

import type { FallbackModelObject } from "../config/schema/fallback-models"
import type { DelegatedModelConfig } from "./model-resolution-types"
import type { FallbackEntry } from "./model-requirements"

export type DelegatedRouteGate =
  | { readonly ok: true; readonly fallbackChain: FallbackEntry[] | undefined }
  | { readonly ok: false; readonly error: string }

/**
 * omo.json `task.allowedProviders` (omo#10378) for a delegated child, fail closed: with the allowlist set, the child's
 * resolved model must name a listed provider - a child with no resolved model would ride an inherited or default
 * route this code cannot prove, so it is refused too - and its fallback chain keeps only listed providers.
 */
export function gateDelegatedRoute(
  model: DelegatedModelConfig | undefined,
  fallbackChain: FallbackEntry[] | undefined,
  allowed: readonly string[] | undefined,
): DelegatedRouteGate {
  if (allowed === undefined) return { ok: true, fallbackChain }
  const selector = model === undefined ? "" : `${model.providerID}/${model.modelID}`
  if (disallowedProvider(selector, allowed) !== undefined)
    return { ok: false, error: allowedProvidersRefusal(selector, allowed) }
  return { ok: true, fallbackChain: allowedFallbackChain(fallbackChain, allowed) }
}

export function allowedFallbackChain(
  fallbackChain: FallbackEntry[] | undefined,
  allowed: readonly string[] | undefined,
): FallbackEntry[] | undefined {
  if (fallbackChain === undefined || allowed === undefined) return fallbackChain
  return fallbackChain.flatMap((entry) => {
    const providers = entry.providers.filter((provider) => isProviderAllowed(`${provider}/${entry.model}`, allowed))
    return providers.length === 0 ? [] : [{ ...entry, providers }]
  })
}

/** Runtime fallback entries (`provider/model` strings or objects) whose provider is listed. */
export function allowedFallbackModels(
  models: (string | FallbackModelObject)[],
  allowed: readonly string[] | undefined,
): (string | FallbackModelObject)[] {
  if (allowed === undefined) return models
  return models.filter((entry) => isProviderAllowed(typeof entry === "string" ? entry : entry.model, allowed))
}
