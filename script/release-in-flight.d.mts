export type WorkflowRunSummary = {
  id: number
  status: string
  conclusion: string | null
  event: string
  display_title: string
  html_url: string
}
export function findReleaseInFlight(runs: readonly WorkflowRunSummary[], selfRunId: number): WorkflowRunSummary | null
