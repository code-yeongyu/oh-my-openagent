/**
 * What enroll needs of the machine it enrolls: the part of the unified box dialect core (unibox design/SPEC.md,
 * section 4) it calls. A unibox box, a Doriterm machine and an ssh host (`sshTarget`) each have it; enroll never asks
 * which one it was handed.
 */
export type TargetExecOptions = {
  readonly stdin?: string
  readonly timeoutSeconds?: number
}

export type TargetExecResult = {
  /** A non-zero exit is a result, not an error. */
  readonly exitCode: number | undefined
  readonly stdout: string
  readonly timedOut: boolean
}

export type EnrollTarget = {
  readonly name: string
  /** A string is run by the machine's shell. */
  readonly exec: (command: string, options?: TargetExecOptions) => Promise<TargetExecResult>
  /** Starts a command that keeps running and returns at once; enroll reads what it leaves behind with `exec`. */
  readonly spawn: (command: string) => Promise<unknown>
}

/**
 * How a target call failed, read from the error it threw: the dialect's `kind` (`auth`, `unreachable`, `timeout`, ...)
 * and, for a host key the caller does not trust, the code `host_unverified`. Never its message, which is the target's.
 */
export type TargetFailure = "host_unverified" | "auth" | "unreachable"

export function targetFailure(error: unknown): TargetFailure | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const { kind, code } = error as { readonly kind?: unknown; readonly code?: unknown }
  if (code === "host_unverified") return "host_unverified"
  if (kind === "auth") return "auth"
  if (kind === "unreachable" || kind === "timeout" || kind === "outcome_unknown") return "unreachable"
  return undefined
}

/** The error a target adapter throws: the dialect's shape, with a fixed message. */
export class TargetError extends Error {
  override readonly name = "TargetError"
  constructor(
    readonly kind: "auth" | "unreachable",
    readonly code: string,
  ) {
    super(`the target answered ${kind} (${code})`)
  }
}
