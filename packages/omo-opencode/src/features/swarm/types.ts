export type SwarmStatus = "awaiting_approval" | "probing" | "active" | "parked" | "complete" | "cancelled"

export type SwarmLimits = {
  readonly spendCapUsd: number | null
  readonly crewMemoryGb: number | null
  readonly allowedModels: readonly string[]
}

export type CrewThread = {
  readonly id: string
  readonly title: string
  readonly model: string
  readonly memoryGb: number
  /** Local stand-in for the isolated cloud VM: a dedicated git worktree. */
  readonly worktreePath: string
  readonly isolated: boolean
  readonly parentCrewId: string | null
  readonly status: "running" | "complete" | "failed"
}

export type SwarmState = {
  readonly id: string
  readonly goal: string
  readonly verificationBar: string | null
  readonly status: SwarmStatus
  readonly limits: SwarmLimits
  readonly spentUsd: number
  readonly runningMemoryGb: number
  readonly crew: readonly CrewThread[]
  readonly asks: readonly SwarmAsk[]
  readonly createdAt: string
  readonly updatedAt: string
}

export type AskKind = "approval" | "decision" | "limit-raise" | "limit-exhausted"

export type SwarmAsk = {
  readonly id: string
  readonly kind: AskKind
  readonly title: string
  readonly body: string | null
  /** Proposed new totals when kind is limit-raise / approval. */
  readonly proposedLimits: SwarmLimits | null
  readonly status: "open" | "approved" | "rejected" | "answered"
  readonly answer: string | null
  readonly createdAt: string
  readonly answeredAt: string | null
}

export type IssueStatus = "open" | "claimed" | "done" | "dropped"

export type SwarmIssue = {
  readonly id: string
  readonly title: string
  readonly status: IssueStatus
  readonly owner: string | null
  readonly threadId: string | null
  readonly updatedAt: string
}

export type NodeTier = "captain" | "crew" | "subagent"

export type SwarmNode = {
  readonly id: string
  /** Subagent tree the node belongs to (its root crew thread id). */
  readonly treeId: string
  readonly tier: NodeTier
  readonly parentId: string | null
  readonly swarmId: string | null
}

export type Handoff = {
  readonly from: string
  readonly to: string
  readonly body: string
  readonly noReply: boolean
  readonly at: string
}

export type WakeEventKind = "complete" | "progress" | "failure" | "refusal" | "ask-open" | "archive" | "pr-merged"

export type WakeEvent = {
  readonly kind: WakeEventKind
  readonly threadId: string
  readonly summary: string
  readonly at: number
}

export type PlanTierName = "pilot" | "suggested" | "extended" | "custom"

export type PlanTier = {
  readonly name: PlanTierName
  readonly spendCapUsd: number
  readonly crewMemoryGb: number
  readonly maxCrew: number
  readonly probeFirst: boolean
}

export type GoalAnchor =
  | { readonly kind: "metric"; readonly name: string; readonly target: number }
  | { readonly kind: "step"; readonly target: number }
  | { readonly kind: "verification"; readonly bar: string }

export function modelFamily(model: string): string {
  const slash = model.indexOf("/")
  return slash > 0 ? model.slice(0, slash) : model
}
