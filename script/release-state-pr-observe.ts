import { z } from "zod"

export type ObservedPr = {
  readonly number: number
  readonly state: "OPEN" | "CLOSED" | "MERGED"
  readonly headRefOid: string
  readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN"
  readonly mergeStateStatus: string
  readonly armed: boolean
}

export type GraphQlRunner = (...args: string[]) => string

const PrNodeSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  headRefOid: z.string(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).nullable().optional(),
  mergeStateStatus: z.string().nullable().optional(),
  autoMergeRequest: z.unknown().nullable().optional(),
})

const SinglePrResponseSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: PrNodeSchema.nullable(),
    }),
  }),
})

const BranchPrResponseSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequests: z.object({
        nodes: z.array(PrNodeSchema),
      }),
    }),
  }),
})

const OBSERVE_PR_QUERY = `
  query($owner:String!, $name:String!, $number:Int!) {
    repository(owner:$owner, name:$name) {
      pullRequest(number:$number) {
        number
        state
        headRefOid
        mergeable
        mergeStateStatus
        autoMergeRequest { enabledAt }
      }
    }
  }
`

const FIND_BRANCH_PR_QUERY = `
  query($owner:String!, $name:String!, $headRefName:String!) {
    repository(owner:$owner, name:$name) {
      pullRequests(states:OPEN, baseRefName:"dev", headRefName:$headRefName, first:5) {
        nodes {
          number
          state
          headRefOid
          mergeable
          mergeStateStatus
          autoMergeRequest { enabledAt }
        }
      }
    }
  }
`

function readErrorStderr(error: Error): string | undefined {
  if (!("stderr" in error)) return undefined
  const stderr = error.stderr
  if (typeof stderr === "string") return stderr
  if (Buffer.isBuffer(stderr)) return stderr.toString("utf8")
  return undefined
}

export function formatErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    const stderr = readErrorStderr(error)?.trim()
    if (stderr) return stderr
    return error.message
  }
  return String(error)
}

function combinedErrorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const stderr = readErrorStderr(error)
  return stderr ? `${error.message}\n${stderr}` : error.message
}

function isTransientGraphQlError(error: unknown): boolean {
  return /\b(?:500|502|503|504)\b|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|timed out|Something went wrong while executing your query|temporarily unavailable|Bad Gateway|Service Unavailable/i.test(
    combinedErrorText(error),
  )
}

export function isRetryableAutoMergeError(error: unknown): boolean {
  const text = combinedErrorText(error)
  return (
    /expected head oid does not match/i.test(text) ||
    /not in the correct state to enable auto-merge/i.test(text) ||
    /Pull request is in clean status/i.test(text) ||
    isTransientGraphQlError(error)
  )
}

export function isAlreadyArmedError(error: unknown): boolean {
  return /Auto merge is already enabled/i.test(combinedErrorText(error))
}

export function isAlreadyDisarmedError(error: unknown): boolean {
  return /Auto merge is not enabled|Pull request is closed|Pull request is already merged/i.test(
    combinedErrorText(error),
  )
}

export function isAlreadyClosedError(error: unknown): boolean {
  return /Pull request is already closed|Pull request is already merged|already closed/i.test(combinedErrorText(error))
}

export function isPrAlreadyExistsError(error: unknown): boolean {
  return /A pull request already exists/i.test(combinedErrorText(error))
}

export function isBranchPropagationLagError(error: unknown): boolean {
  const text = combinedErrorText(error)
  return (
    /No commits between|Head sha can't be blank|Head ref must be a branch|is not a valid branch|Reference does not exist/i.test(
      text,
    ) || isTransientGraphQlError(error)
  )
}

function toObservedPr(node: z.infer<typeof PrNodeSchema>): ObservedPr {
  return {
    number: node.number,
    state: node.state,
    headRefOid: node.headRefOid,
    mergeable: node.mergeable ?? "UNKNOWN",
    mergeStateStatus: node.mergeStateStatus ?? "UNKNOWN",
    armed: node.autoMergeRequest !== null && node.autoMergeRequest !== undefined,
  }
}

function splitRepo(repo: string): { readonly owner: string; readonly name: string } {
  const slash = repo.indexOf("/")
  if (slash <= 0 || slash === repo.length - 1) throw new Error(`invalid repository name: ${repo}`)
  return { owner: repo.slice(0, slash), name: repo.slice(slash + 1) }
}

// Both reads below expect the caller to have checked the lease just before; they check it again only after a failed
// attempt. A second check back to back proves nothing and cost a remote round trip each time (#17697).
export async function observePr(params: {
  readonly repo: string
  readonly prNumber: number
  readonly runGh: GraphQlRunner
  readonly matchesLease: () => boolean
  readonly sleep: (ms: number) => Promise<void>
  readonly delaysMs: readonly number[]
}): Promise<{ readonly kind: "ok"; readonly pr: ObservedPr } | { readonly kind: "stale" }> {
  const { owner, name } = splitRepo(params.repo)
  const maxAttempts = params.delaysMs.length + 1
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1 && !params.matchesLease()) return { kind: "stale" }
    try {
      const raw = params.runGh(
        "api",
        "graphql",
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${params.prNumber}`,
        "-f",
        `query=${OBSERVE_PR_QUERY}`,
      )
      const parsed = SinglePrResponseSchema.parse(JSON.parse(raw))
      const node = parsed.data.repository.pullRequest
      if (!node) throw new Error(`PR #${params.prNumber} not found in ${params.repo}`)
      return { kind: "ok", pr: toObservedPr(node) }
    } catch (error) {
      if (!params.matchesLease()) return { kind: "stale" }
      if (!isTransientGraphQlError(error) || attempt >= maxAttempts) throw error
      const delayMs = params.delaysMs[attempt - 1]
      if (delayMs !== undefined) await params.sleep(delayMs)
    }
  }
  throw new Error(`failed to observe PR #${params.prNumber}`)
}

export async function findOpenPrForBranch(params: {
  readonly repo: string
  readonly branch: string
  readonly runGh: GraphQlRunner
  readonly matchesLease: () => boolean
  readonly sleep: (ms: number) => Promise<void>
  readonly delaysMs: readonly number[]
}): Promise<{ readonly kind: "ok"; readonly pr: ObservedPr | null } | { readonly kind: "stale" }> {
  const { owner, name } = splitRepo(params.repo)
  const maxAttempts = params.delaysMs.length + 1
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1 && !params.matchesLease()) return { kind: "stale" }
    try {
      const raw = params.runGh(
        "api",
        "graphql",
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `headRefName=${params.branch}`,
        "-f",
        `query=${FIND_BRANCH_PR_QUERY}`,
      )
      const parsed = BranchPrResponseSchema.parse(JSON.parse(raw))
      const node = parsed.data.repository.pullRequests.nodes[0]
      return { kind: "ok", pr: node ? toObservedPr(node) : null }
    } catch (error) {
      if (!params.matchesLease()) return { kind: "stale" }
      if (!isTransientGraphQlError(error) || attempt >= maxAttempts) throw error
      const delayMs = params.delaysMs[attempt - 1]
      if (delayMs !== undefined) await params.sleep(delayMs)
    }
  }
  throw new Error(`failed to query open PR for branch ${params.branch}`)
}
