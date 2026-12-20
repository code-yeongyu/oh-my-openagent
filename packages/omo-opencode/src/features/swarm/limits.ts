import type { SwarmLimits } from "./types"

/**
 * Deterministic Captain limits, mirroring Capy runtime enforcement:
 * spend is checked before every step (no new step starts at 100%),
 * crew memory is checked on every VM (worktree) start, and allowed
 * models are checked on every dispatch. Only an approved Ask may
 * raise a limit; reaching a cap parks the fleet instead of overshooting.
 */
export type LimitBlocker =
  | { readonly blocked: true; readonly reason: "spend-cap" | "crew-memory" | "model-not-allowed"; readonly detail: string }
  | { readonly blocked: false }

export function checkSpend(limits: SwarmLimits, spentUsd: number, nextStepCostUsd = 0): LimitBlocker {
  if (limits.spendCapUsd === null) return { blocked: false }
  const projected = spentUsd + Math.max(0, nextStepCostUsd)
  if (projected >= limits.spendCapUsd) {
    return {
      blocked: true,
      reason: "spend-cap",
      detail: `spend $${projected.toFixed(2)} would reach the $${limits.spendCapUsd.toFixed(2)} cap; no new step starts at 100%`,
    }
  }
  return { blocked: false }
}

export function checkCrewMemory(limits: SwarmLimits, runningMemoryGb: number, nextCrewMemoryGb: number): LimitBlocker {
  if (limits.crewMemoryGb === null) return { blocked: false }
  const projected = runningMemoryGb + nextCrewMemoryGb
  if (projected > limits.crewMemoryGb) {
    return {
      blocked: true,
      reason: "crew-memory",
      detail: `crew memory ${projected} GB would exceed the ${limits.crewMemoryGb} GB running cap`,
    }
  }
  return { blocked: false }
}

export function checkModelAllowed(limits: SwarmLimits, model: string): LimitBlocker {
  if (limits.allowedModels.length === 0) return { blocked: false }
  if (!limits.allowedModels.includes(model)) {
    return {
      blocked: true,
      reason: "model-not-allowed",
      detail: `model ${model} is not in the approved allowlist [${limits.allowedModels.join(", ")}]`,
    }
  }
  return { blocked: false }
}

export function checkDispatch(args: {
  readonly limits: SwarmLimits
  readonly spentUsd: number
  readonly runningMemoryGb: number
  readonly model: string
  readonly nextStepCostUsd?: number
  readonly nextCrewMemoryGb?: number
}): LimitBlocker {
  const modelBlock = checkModelAllowed(args.limits, args.model)
  if (modelBlock.blocked) return modelBlock
  const spendBlock = checkSpend(args.limits, args.spentUsd, args.nextStepCostUsd ?? 0)
  if (spendBlock.blocked) return spendBlock
  return checkCrewMemory(args.limits, args.runningMemoryGb, args.nextCrewMemoryGb ?? 0)
}

export function spendFraction(limits: SwarmLimits, spentUsd: number): number | null {
  if (limits.spendCapUsd === null || limits.spendCapUsd <= 0) return null
  return spentUsd / limits.spendCapUsd
}

export function isParkedAtCap(limits: SwarmLimits, spentUsd: number): boolean {
  return limits.spendCapUsd !== null && spentUsd >= limits.spendCapUsd
}

/** Limit raises are person-only. Agent actors must open a limit-raise Ask instead. */
export function assertCanRaiseLimit(actor: string): void {
  if (actor !== "user") {
    throw new Error(`only a person can raise a swarm limit (actor=${actor}); open a limit-raise Ask through the Captain`)
  }
}
