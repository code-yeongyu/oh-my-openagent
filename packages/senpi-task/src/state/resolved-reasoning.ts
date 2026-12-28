import type { ResolvedModelRecord } from "./types"

// Legacy spellings stay in the read chain until the deprecation window closes: older persisted
// records carry `reasoning_effort` and older runtime-fallback events carry `variant`.
export function readResolvedReasoning(model: ResolvedModelRecord): string | undefined {
  return model.reasoning ?? model.reasoning_effort ?? model.variant
}

/** `next` at its own level, else at the one of `current`: a hop keeps the level, whether the engine or omo makes it. */
export function inheritReasoning(
  next: ResolvedModelRecord,
  current: ResolvedModelRecord | undefined,
): ResolvedModelRecord {
  const level = current === undefined ? undefined : readResolvedReasoning(current)
  return level === undefined || readResolvedReasoning(next) !== undefined ? next : { ...next, reasoning: level }
}

/** The level a child on this model is launched with. Every launch reads it here: first start, rebuild and fallback. */
export function resolvedReasoningFields(model: ResolvedModelRecord | undefined): {
  readonly reasoning?: string
  readonly variant?: string
} {
  const reasoning = model === undefined ? undefined : readResolvedReasoning(model)
  return reasoning === undefined ? {} : { reasoning, variant: reasoning }
}
