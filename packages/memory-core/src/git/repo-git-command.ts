// The one place a memory repository spawns git: cwd, default timeout, and a non-interactive env.

import type { GitExec, GitExecResult } from "./exec"
import { commandError } from "./repo-arguments"

const GIT_TIMEOUT_MS = 30_000

export interface GitSpawnOptions {
  readonly beforeSpawn?: () => Promise<void>
  readonly indexFile?: string
  readonly processGroup?: boolean
}

export class GitCommand {
  constructor(
    readonly dir: string,
    private readonly exec: GitExec,
  ) {}

  async run(
    argv: readonly string[],
    timeoutMs?: number,
    signal?: AbortSignal,
    spawn: GitSpawnOptions = {},
  ): Promise<GitExecResult> {
    const result = await this.result(argv, undefined, timeoutMs, signal, spawn)
    if (result.code !== 0) throw commandError(argv, result)
    return result
  }

  result(
    argv: readonly string[],
    stdin?: string,
    timeoutMs = GIT_TIMEOUT_MS,
    signal?: AbortSignal,
    spawn: GitSpawnOptions = {},
  ): Promise<GitExecResult> {
    return this.exec.run(argv, {
      cwd: this.dir,
      timeoutMs,
      ...spawn,
      ...(signal === undefined ? {} : { signal }),
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      ...(stdin === undefined ? {} : { stdin }),
    })
  }
}
