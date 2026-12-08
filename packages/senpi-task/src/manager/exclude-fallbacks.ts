import { isExcludedModel, isProviderAllowed } from "@oh-my-opencode/omo-config-core"

import { splitModelDecorators } from "../senpi/explicit-pin"
import type { ManagedRunner, ManagedStartSpec } from "./types"

/** omo.json `exclude_models` patterns, or a getter read at every launch so a mid-session edit applies. */
export type ExcludedModelPatterns = readonly string[] | (() => readonly string[] | undefined) | undefined

/** omo.json `task.allowedProviders` (omo#10378), or a getter read at every launch; undefined allows every provider. */
export type AllowedProviders = readonly string[] | (() => readonly string[] | undefined) | undefined

export const currentList = (list: ExcludedModelPatterns | AllowedProviders): readonly string[] | undefined =>
  typeof list === "function" ? list() : list

/**
 * A runner whose children never carry an excluded model, or one whose provider `task.allowedProviders` keeps out, in
 * their fallback chain. A record persisted before the model was added to `exclude_models` (or before the allowlist was
 * set) still lists it, and respawn and resume rebuild the child's chain from that record, so the chain is filtered at
 * the runner every launch goes through.
 */
export function withoutExcludedFallbacks(
  runner: ManagedRunner,
  patterns: ExcludedModelPatterns,
  allowedProviders?: AllowedProviders,
): ManagedRunner {
  if (
    (patterns === undefined || (typeof patterns !== "function" && patterns.length === 0)) &&
    allowedProviders === undefined
  )
    return runner
  const filter = (spec: ManagedStartSpec): ManagedStartSpec => {
    if (spec.fallbackModels === undefined) return spec
    const excluded = currentList(patterns)
    const allowed = currentList(allowedProviders)
    return {
      ...spec,
      fallbackModels: spec.fallbackModels.filter((model) => {
        const selector = `${model.provider}/${model.model_id}`
        return !isExcludedModel(selector, excluded) && isProviderAllowed(selector, allowed)
      }),
    }
  }
  const resume = runner.resume
  return {
    start: (spec) => runner.start(filter(spec)),
    ...(resume === undefined
      ? {}
      : { resume: (spec: ManagedStartSpec, sessionPath: string) => resume.call(runner, filter(spec), sessionPath) }),
  }
}

/** The same filter over `provider/model[:level]` selectors, for a process child's rebuilt chain. */
export function withoutExcludedSelectors(
  selectors: readonly string[],
  patterns: readonly string[] | undefined,
  allowedProviders?: readonly string[],
): readonly string[] {
  if ((patterns === undefined || patterns.length === 0) && allowedProviders === undefined) return selectors
  return selectors.filter((selector) => {
    const base = splitModelDecorators(selector).base
    return !isExcludedModel(base, patterns) && isProviderAllowed(base, allowedProviders)
  })
}
