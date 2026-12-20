import { isParkedAtCap } from "./limits"
import type { GoalAnchor, PlanTier, SwarmState } from "./types"

/**
 * Captain planning: propose approval tiers up front, force a pilot
 * probe on large sweeps, and re-plan deterministically from durable
 * rows (same rows in, same actions out, every turn, even after a
 * restart). No consequential orchestration state lives only in memory.
 */
export function proposePlan(args: {
  readonly openIssueCount: number
  readonly suggestedSpendUsd: number
  readonly suggestedCrewMemoryGb: number
  readonly pilotThresholdIssues: number
  readonly probeFirst: boolean
}): readonly PlanTier[] {
  const large = args.openIssueCount > args.pilotThresholdIssues
  const probe = args.probeFirst || large
  return [
    { name: "pilot", spendCapUsd: Math.max(1, args.suggestedSpendUsd * 0.25), crewMemoryGb: Math.max(8, args.suggestedCrewMemoryGb * 0.25), maxCrew: 2, probeFirst: true },
    { name: "suggested", spendCapUsd: args.suggestedSpendUsd, crewMemoryGb: args.suggestedCrewMemoryGb, maxCrew: 8, probeFirst: probe },
    { name: "extended", spendCapUsd: args.suggestedSpendUsd * 2, crewMemoryGb: args.suggestedCrewMemoryGb * 2, maxCrew: 32, probeFirst: probe },
    { name: "custom", spendCapUsd: args.suggestedSpendUsd, crewMemoryGb: args.suggestedCrewMemoryGb, maxCrew: 8, probeFirst: probe },
  ]
}

export type ReplanAction =
  | { readonly kind: "wait-for-approval" }
  | { readonly kind: "parked"; readonly reason: string }
  | { readonly kind: "launch-wave"; readonly maxCrew: number }
  | { readonly kind: "done" }

export function replan(state: SwarmState): ReplanAction {
  if (state.status === "awaiting_approval") return { kind: "wait-for-approval" }
  if (state.status === "complete") return { kind: "done" }
  if (state.status === "parked" || isParkedAtCap(state.limits, state.spentUsd)) {
    return { kind: "parked", reason: `spend $${state.spentUsd.toFixed(2)} reached cap $${state.limits.spendCapUsd ?? "none"}` }
  }
  const running = state.crew.filter((c) => c.status === "running").length
  return { kind: "launch-wave", maxCrew: Math.max(0, 8 - running) }
}

export function evaluateGoal(args: {
  readonly anchor: GoalAnchor
  readonly doneIssues: number
  readonly lastMetricValue: number | null
  readonly latestVerdictVerified: boolean | null
}): { readonly met: boolean; readonly detail: string } {
  const { anchor } = args
  if (anchor.kind === "step") {
    return { met: args.doneIssues >= anchor.target, detail: `step goal ${args.doneIssues}/${anchor.target} issues done` }
  }
  if (anchor.kind === "metric") {
    const met = args.lastMetricValue !== null && args.lastMetricValue >= anchor.target
    return { met, detail: `metric ${anchor.name}=${args.lastMetricValue ?? "unrecorded"} target ${anchor.target}` }
  }
  return { met: args.latestVerdictVerified === true, detail: `verification bar: ${anchor.bar}` }
}
