// Synchronous git for callers that cannot await (the memory commit hooks, sync space resolution). On Windows
// it starts git by an absolute path, never by a bare name looked up in the working directory (#12146).

import { spawnSync } from "node:child_process"

import { GitNotFoundError } from "./errors"
import { withNoOptionalLocks } from "./exec-environment"
import { GitBatchArgumentError, resolveWin32GitSync, win32GitInvocation } from "./win32-git-launch"

export interface GitSyncOptions {
  readonly cwd?: string
  readonly env: NodeJS.ProcessEnv
  readonly maxBuffer?: number
}

export interface GitSyncResult {
  /** git's exit code; null when git could not be started (not found, or an argument a batch wrapper refuses). */
  readonly status: number | null
  readonly stdout: string
}

const NOT_STARTED: GitSyncResult = { status: null, stdout: "" }

export function spawnGitSync(
  args: readonly string[],
  options: GitSyncOptions,
  platform: NodeJS.Platform = process.platform,
): GitSyncResult {
  const environment = withNoOptionalLocks(options.env, platform)
  let file = "git"
  let argv: readonly string[] = args
  let verbatim = false
  if (platform === "win32") {
    const git = resolveWin32GitSync(environment)
    if (git === null) return NOT_STARTED
    try {
      const invocation = win32GitInvocation(git, args, environment)
      file = invocation.file
      argv = invocation.args
      verbatim = invocation.launch.verbatimArguments
    } catch (error) {
      if (error instanceof GitBatchArgumentError || error instanceof GitNotFoundError) return NOT_STARTED
      throw error
    }
  }
  const result = spawnSync(file, [...argv], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: environment,
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
    ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
  })
  return { status: result.status, stdout: result.stdout ?? "" }
}
