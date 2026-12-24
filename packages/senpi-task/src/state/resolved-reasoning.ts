import type { ResolvedModelRecord } from "./types"

// Legacy spellings stay in the read chain until the deprecation window closes: older persisted
// records carry `reasoning_effort` and older runtime-fallback events carry `variant`.
export function readResolvedReasoning(model: ResolvedModelRecord): string | undefined {
  return model.reasoning ?? model.reasoning_effort ?? model.variant
}

/** The level a child on this model is launched with. Every launch reads it here: first start, rebuild and fallback. */
export function resolvedReasoningFields(model: ResolvedModelRecord | undefined): {
  readonly reasoning?: string
  readonly variant?: string
} {
  const reasoning = model === undefined ? undefined : readResolvedReasoning(model)
  return reasoning === undefined ? {} : { reasoning, variant: reasoning }
}
