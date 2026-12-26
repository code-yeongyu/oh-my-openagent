import { GitCommandTimeoutError, runGit, type GitOptions } from "./command"

const BASELINE_GIT_TIMEOUT_MS = 10_000
const BASELINE_READ_CONFIG = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"] as const
const BASELINE_READ_ENV = { GIT_OPTIONAL_LOCKS: "0" } as const

export interface BaselineReadRetryDetails {
  readonly args: readonly string[]
  readonly cwd: string
  readonly timeoutMs: number
}
export interface BaselineCaptureOptions {
  readonly onReadRetry?: (details: BaselineReadRetryDetails) => void
  readonly runGit?: typeof runGit
}

const logBaselineReadRetry = (details: BaselineReadRetryDetails): void => {
  console.warn("[isolation-core] retrying timed-out read-only Git command", details)
}
/** A read-only git command with a short limit and one retry when it runs into that limit. */
export async function runBaselineRead(
  args: string[],
  gitOptions: GitOptions,
  captureOptions: BaselineCaptureOptions = {},
): ReturnType<typeof runGit> {
  const executeGit = captureOptions.runGit ?? runGit
  const hardenedArgs = [...BASELINE_READ_CONFIG, ...args]
  const hardenedOptions = {
    ...gitOptions,
    env: { ...gitOptions.env, ...BASELINE_READ_ENV },
    timeoutMs: gitOptions.timeoutMs ?? BASELINE_GIT_TIMEOUT_MS,
  }
  const attempt = () => executeGit(hardenedArgs, hardenedOptions)
  try {
    return await attempt()
  } catch (error) {
    if (!(error instanceof GitCommandTimeoutError)) throw error
    const onReadRetry = captureOptions.onReadRetry ?? logBaselineReadRetry
    onReadRetry({ args, cwd: gitOptions.cwd, timeoutMs: error.timeoutMs })
    return attempt()
  }
}
