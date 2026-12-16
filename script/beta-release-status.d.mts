export type BetaJobResult = "success" | "failure" | "cancelled" | "skipped"
export type BetaJobResults = {
  release: BetaJobResult
  "publish-wrapper": BetaJobResult
  "post-publish-verify": BetaJobResult
  "installer-mirror-assets": BetaJobResult
  "installer-mirror": BetaJobResult
  "installer-mirror-beta": BetaJobResult
}
export type BetaReleaseStatus = {
  outcome: "success" | "failure"
  state: "success" | "failure" | "error"
  description: string
}
export function decideBetaReleaseStatus(input: {
  child: boolean
  cancelled?: boolean
  version: string
  results: BetaJobResults
}): BetaReleaseStatus
