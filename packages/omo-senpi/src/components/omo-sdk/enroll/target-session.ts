import type { EnrollPorts } from "."
import { linesOf } from "./events"
import { type EnrollStep, StepRefusal } from "./outcome"
import { type RemoteProgram, remoteCommand } from "./remote"
import { type EnrollTarget, type TargetExecOptions, type TargetExecResult, targetFailure } from "./target"

export type Run = { readonly lines: readonly string[]; readonly exit: { readonly code: number | undefined } }

/** One enrollment's calls on its target, each turned into a typed refusal when the target cannot be reached. */
export type TargetSession = {
  readonly target: EnrollTarget
  readonly api: string
  readonly ports: EnrollPorts
  readonly signal: AbortSignal | undefined
  readonly begin: (step: EnrollStep) => void
  readonly reached: <T>(call: () => Promise<T>) => Promise<T>
  readonly exec: (command: string, options?: TargetExecOptions) => Promise<TargetExecResult>
  readonly run: (program: RemoteProgram, options?: TargetExecOptions) => Promise<Run>
}

export const cancelled = () => new StepRefusal("cancelled", "the enrollment was cancelled", "enroll again")

export function targetSession(options: {
  readonly target: EnrollTarget
  readonly ports: EnrollPorts
  readonly signal: AbortSignal | undefined
  readonly begin: (step: EnrollStep) => void
}): TargetSession {
  const { target, signal } = options
  const reached = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call()
    } catch (error) {
      if (signal?.aborted === true) throw cancelled()
      switch (targetFailure(error)) {
        case "host_unverified":
          throw new StepRefusal(
            "target_host_unverified",
            "the target's host key is unknown or changed",
            "check the host key out of band, add it to known hosts or pass its host key, then enroll again",
          )
        case "auth":
          throw new StepRefusal(
            "target_auth_failed",
            "the target refused this caller's credentials",
            "give the target a key or login it accepts, then enroll again",
          )
        default:
          throw new StepRefusal(
            "target_unreachable",
            "the target could not be reached",
            "check the target, then retry",
            {
              name: error instanceof Error ? error.name : typeof error,
            },
          )
      }
    }
  }
  const exec = (command: string, execOptions: TargetExecOptions = {}) =>
    reached<TargetExecResult>(() => target.exec(command, execOptions))
  const run = async (program: RemoteProgram, execOptions: TargetExecOptions = {}): Promise<Run> => {
    const result = await exec(remoteCommand(program), execOptions)
    return { lines: linesOf(result.stdout), exit: { code: result.timedOut ? undefined : result.exitCode } }
  }
  return { ...options, api: options.ports.origin, reached, exec, run }
}
