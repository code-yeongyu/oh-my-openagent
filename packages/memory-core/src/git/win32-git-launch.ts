// How memory git starts on Windows (#12146, #15784): always by an absolute path, never by a bare `git` that
// Windows would look up in the memory repository first. A batch wrapper runs through cmd.exe given its
// absolute path, because cmd.exe would otherwise search the working directory for the first token again.

import { win32 } from "node:path"

import { existsSync } from "../fs/resilient"
import { GitError, GitNotFoundError } from "./errors"
import type { GitExecOptions, GitExecResult } from "./exec"
import {
  type IsFile,
  isFullyQualifiedWin32,
  isWin32BatchFile,
  resolveWin32Executable,
  win32PathValue,
} from "./win32-executable"

/** How the process is launched: verbatim arguments hand cmd.exe a command line it parses itself. */
export interface GitLaunch {
  readonly verbatimArguments: boolean
}

export type GitCommandRunner = (
  executable: string,
  argv: readonly string[],
  options: GitExecOptions,
  environment: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
  launch?: GitLaunch,
) => Promise<GitExecResult>

/** A batch-wrapper git cannot be given this argument: cmd.exe would read it as command syntax (BatBadBut). */
export class GitBatchArgumentError extends GitError {
  constructor(readonly argument: string) {
    super(
      `git on this device is a batch wrapper, and cmd.exe cannot be given this argument safely: ${JSON.stringify(argument)}`,
    )
  }
}

const BATCH_UNSAFE = /["%&|<>^\r\n]/

const WINDOWS_GIT_CANDIDATES = [
  ["ProgramFiles", ["Git", "cmd", "git.exe"]],
  ["ProgramW6432", ["Git", "cmd", "git.exe"]],
  ["ProgramFiles(x86)", ["Git", "cmd", "git.exe"]],
  ["LOCALAPPDATA", ["Programs", "Git", "cmd", "git.exe"]],
] as const

function environmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  for (const [key, value] of Object.entries(environment)) {
    if (key.toLowerCase() !== name.toLowerCase() || value === undefined) continue
    const trimmed = value.trim()
    if (trimmed.length > 0) return trimmed
  }
  return undefined
}

/** The Git for Windows install locations tried when PATH has no git (a "Git Bash only" install). */
export function windowsGitExecutables(environment: NodeJS.ProcessEnv): string[] {
  const seen = new Set<string>()
  const candidates: string[] = []
  for (const [environmentName, pathParts] of WINDOWS_GIT_CANDIDATES) {
    const root = environmentValue(environment, environmentName)
    if (root === undefined || !/^[A-Za-z]:[\\/]/.test(root)) continue
    const candidate = win32.join(root, ...pathParts)
    const normalized = win32.normalize(candidate).toLowerCase()
    if (seen.has(normalized)) continue
    seen.add(normalized)
    candidates.push(candidate)
  }
  return candidates
}

export function isGitNotFoundFromEnoent(error: unknown): error is GitNotFoundError {
  if (!(error instanceof GitNotFoundError) || !(error.cause instanceof Error)) return false
  return (error.cause as NodeJS.ErrnoException).code === "ENOENT"
}

/**
 * git's absolute path from PATH, remembered per PATH value. A miss is never remembered, so git installed while
 * omo runs is found on the next call; a remembered path that no longer spawns is forgotten and looked up again.
 */
export interface Win32GitResolver {
  resolve(environment: NodeJS.ProcessEnv): string | null
  forget(environment: NodeJS.ProcessEnv): void
}

export function createWin32GitResolver(isFile?: IsFile): Win32GitResolver {
  const found = new Map<string, string>()
  return {
    resolve(environment) {
      const pathValue = win32PathValue(environment)
      const known = found.get(pathValue)
      if (known !== undefined) return known
      const resolved = resolveWin32Executable("git", environment, isFile)
      if (resolved !== null) found.set(pathValue, resolved)
      return resolved
    },
    forget: (environment) => void found.delete(win32PathValue(environment)),
  }
}

function commandProcessor(environment: NodeJS.ProcessEnv): string {
  const systemRoot = environmentValue(environment, "SystemRoot")
  if (systemRoot === undefined || !isFullyQualifiedWin32(systemRoot)) {
    throw new GitNotFoundError({
      cause: new Error("SystemRoot is not set, so cmd.exe cannot be located to run a batch-wrapper git"),
    })
  }
  return win32.join(systemRoot, "System32", "cmd.exe")
}

/** The process Windows is asked to start for an absolute git: git itself, or cmd.exe running a batch wrapper by path. */
export interface Win32Invocation {
  readonly file: string
  readonly args: readonly string[]
  readonly launch: GitLaunch
}

/** Throws GitBatchArgumentError for an argument cmd.exe would read as command syntax. */
export function win32GitInvocation(
  executable: string,
  argv: readonly string[],
  environment: NodeJS.ProcessEnv,
): Win32Invocation {
  if (!isWin32BatchFile(executable)) return { file: executable, args: argv, launch: { verbatimArguments: false } }
  const unsafe = argv.find((argument) => BATCH_UNSAFE.test(argument))
  if (unsafe !== undefined) throw new GitBatchArgumentError(unsafe)
  const line = [executable, ...argv].map((argument) => `"${argument}"`).join(" ")
  return {
    file: commandProcessor(environment),
    args: ["/d", "/s", "/c", `"${line}"`],
    launch: { verbatimArguments: true },
  }
}

/** git's absolute path for a synchronous caller: PATH, then the Git for Windows install locations; null when none. */
export function resolveWin32GitSync(environment: NodeJS.ProcessEnv, isFile?: IsFile): string | null {
  return (
    resolveWin32Executable("git", environment, isFile) ??
    windowsGitExecutables(environment).find((candidate) => resolveWin32Executable(candidate, environment, isFile)) ??
    null
  )
}

async function launch(
  executable: string,
  argv: readonly string[],
  options: GitExecOptions,
  environment: NodeJS.ProcessEnv,
  run: GitCommandRunner,
): Promise<GitExecResult> {
  const invocation = win32GitInvocation(executable, argv, environment)
  if (!invocation.launch.verbatimArguments) return run(invocation.file, invocation.args, options, environment, "win32")
  return run(invocation.file, invocation.args, options, environment, "win32", invocation.launch)
}

/** Runs git on Windows from PATH, then from the Git for Windows install locations, never from the working directory. */
export async function runWin32Git(
  argv: readonly string[],
  options: GitExecOptions,
  environment: NodeJS.ProcessEnv,
  run: GitCommandRunner,
  resolver: Win32GitResolver,
): Promise<GitExecResult> {
  const fromPath = resolver.resolve(environment)
  if (fromPath !== null) {
    try {
      return await launch(fromPath, argv, options, environment, run)
    } catch (error) {
      if (!isGitNotFoundFromEnoent(error)) throw error
      resolver.forget(environment)
      const moved = resolver.resolve(environment)
      if (moved !== null && moved !== fromPath) return await launch(moved, argv, options, environment, run)
    }
  }
  for (const fallback of windowsGitExecutables(environment)) {
    try {
      return await launch(fallback, argv, options, environment, run)
    } catch (error) {
      if (isGitNotFoundFromEnoent(error)) continue
      throw error
    }
  }
  if (!existsSync(options.cwd)) {
    return { code: 128, stdout: "", stderr: `fatal: cannot change to '${options.cwd}': No such file or directory` }
  }
  const missing: NodeJS.ErrnoException = new Error("spawn git ENOENT: git is not on PATH")
  missing.code = "ENOENT"
  throw new GitNotFoundError({ cause: missing })
}
