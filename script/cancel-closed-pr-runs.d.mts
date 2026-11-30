export interface WorkflowRunRef {
  readonly id: number
  readonly event: string
  readonly head_branch: string | null
  readonly head_repository?: { readonly full_name: string } | null
  readonly pull_requests?: readonly { readonly number: number }[]
}

export interface ClosedPullRequest {
  readonly number: number
  readonly headRef: string
  readonly headRepo: string
  readonly selfRunId: number
}

export function runsToCancel<T extends WorkflowRunRef>(runs: readonly T[], pr: ClosedPullRequest): T[]
