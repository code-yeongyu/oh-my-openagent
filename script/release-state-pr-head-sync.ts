export const DEFAULT_HEAD_SYNC_DELAYS_MS = [1_000, 2_000, 3_000, 5_000, 5_000, 10_000, 10_000, 10_000] as const

export class PrHeadConvergenceError extends Error {
  readonly prNumber: number
  readonly expectedHead: string
  readonly lastObservedHead: string
  readonly attempts: number

  constructor(params: {
    readonly prNumber: number
    readonly expectedHead: string
    readonly lastObservedHead: string
    readonly attempts: number
  }) {
    super(
      `PR #${params.prNumber} headRefOid did not converge to ${params.expectedHead} after ${params.attempts} attempts (last observed: ${params.lastObservedHead || "<empty>"})`,
    )
    this.name = "PrHeadConvergenceError"
    this.prNumber = params.prNumber
    this.expectedHead = params.expectedHead
    this.lastObservedHead = params.lastObservedHead
    this.attempts = params.attempts
  }
}

export class PrAutoMergeHeadMismatchError extends Error {
  readonly prNumber: number
  readonly expectedHead: string
  readonly attempts: number

  constructor(params: {
    readonly prNumber: number
    readonly expectedHead: string
    readonly attempts: number
    readonly cause: unknown
  }) {
    super(
      `PR #${params.prNumber} auto-merge failed after ${params.attempts} attempts for expected head ${params.expectedHead}: ${formatErrorDetail(params.cause)}`,
      { cause: params.cause },
    )
    this.name = "PrAutoMergeHeadMismatchError"
    this.prNumber = params.prNumber
    this.expectedHead = params.expectedHead
    this.attempts = params.attempts
  }
}

function readErrorStderr(error: Error): string | undefined {
  if (!("stderr" in error)) return undefined
  const stderr = error.stderr
  if (typeof stderr === "string") return stderr
  if (Buffer.isBuffer(stderr)) return stderr.toString("utf8")
  return undefined
}

function formatErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    const stderr = readErrorStderr(error)?.trim()
    if (stderr) return stderr
    return error.message
  }
  return String(error)
}

function isPrHeadMismatchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const stderr = readErrorStderr(error)
  const combined = stderr ? `${error.message}\n${stderr}` : error.message
  return /expected head oid does not match/i.test(combined)
}

function assertNever(value: never): never {
  throw new Error(`Unexpected failure variant: ${String(value)}`)
}

type LastAttemptFailure =
  | { readonly kind: "head_not_converged"; readonly observed: string }
  | { readonly kind: "merge_head_mismatch"; readonly error: unknown }

export type ArmAutoMergeInput = {
  readonly prNumber: number
  readonly landing: string
  readonly gh: (...args: string[]) => string
  readonly matchesLease: () => boolean
  readonly onStale: () => void
  readonly sleep: (ms: number) => Promise<void>
  readonly delaysMs?: readonly number[]
}

export async function armAutoMerge(input: ArmAutoMergeInput): Promise<boolean> {
  const delaysMs = input.delaysMs ?? DEFAULT_HEAD_SYNC_DELAYS_MS
  const maxAttempts = delaysMs.length + 1
  let lastFailure: LastAttemptFailure = { kind: "head_not_converged", observed: "" }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!input.matchesLease()) {
      input.onStale()
      return false
    }
    const observedHead = input.gh("view", String(input.prNumber), "--json", "headRefOid", "--jq", ".headRefOid")
    if (observedHead === input.landing) {
      if (!input.matchesLease()) {
        input.onStale()
        return false
      }
      try {
        input.gh(
          "merge",
          String(input.prNumber),
          "--merge",
          "--auto",
          "--match-head-commit",
          input.landing,
          "--delete-branch=false",
        )
        return true
      } catch (error) {
        if (!input.matchesLease()) {
          input.onStale()
          return false
        }
        if (!isPrHeadMismatchError(error)) throw error
        lastFailure = { kind: "merge_head_mismatch", error }
        if (attempt < maxAttempts) {
          const delayMs = delaysMs[attempt - 1]
          if (delayMs !== undefined) {
            console.log(
              `PR #${input.prNumber} auto-merge saw stale head for ${input.landing} (attempt ${attempt}/${maxAttempts}); retrying in ${delayMs}ms.`,
            )
            await input.sleep(delayMs)
          }
          continue
        }
        break
      }
    }
    lastFailure = { kind: "head_not_converged", observed: observedHead }
    if (attempt < maxAttempts) {
      const delayMs = delaysMs[attempt - 1]
      if (delayMs !== undefined) {
        console.log(
          `Waiting for PR #${input.prNumber} headRefOid to converge to ${input.landing} (observed ${observedHead || "<empty>"}, attempt ${attempt}/${maxAttempts}); retrying in ${delayMs}ms.`,
        )
        await input.sleep(delayMs)
      }
    }
  }

  switch (lastFailure.kind) {
    case "head_not_converged":
      throw new PrHeadConvergenceError({
        prNumber: input.prNumber,
        expectedHead: input.landing,
        lastObservedHead: lastFailure.observed,
        attempts: maxAttempts,
      })
    case "merge_head_mismatch":
      throw new PrAutoMergeHeadMismatchError({
        prNumber: input.prNumber,
        expectedHead: input.landing,
        attempts: maxAttempts,
        cause: lastFailure.error,
      })
    default:
      return assertNever(lastFailure)
  }
}
