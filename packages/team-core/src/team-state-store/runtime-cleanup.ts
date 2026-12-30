import { rm, stat } from "node:fs/promises"

import type { TeamModeConfig } from "../config"
import { log } from "../logger"
import { getRuntimeStateDir, resolveBaseDir } from "../team-registry/paths"
import type { RuntimeState } from "../types"
import { removeEmpty } from "./member-worktrees"

function isEnoentError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
}

async function runtimeDirectoryExists(teamRunId: string, config: TeamModeConfig): Promise<boolean> {
  try {
    await stat(getRuntimeStateDir(resolveBaseDir(config), teamRunId))
    return true
  } catch (error) {
    if (isEnoentError(error)) return false
    throw error
  }
}

export async function removeRuntimeDirectory(teamRunId: string, config: TeamModeConfig): Promise<boolean> {
  if (!(await runtimeDirectoryExists(teamRunId, config))) return false
  await rm(getRuntimeStateDir(resolveBaseDir(config), teamRunId), { recursive: true, force: true })
  return true
}

/**
 * After an interruption nobody knows what happened to a member's directory since, so recovery removes only that
 * directory, and only when it is empty. It has nobody to answer to, so what it leaves is named in the log.
 */
export async function removeRecoveredWorktrees({ teamRunId, members }: RuntimeState): Promise<void> {
  const kept: string[] = []
  for (const { worktreePath, worktreeCreated } of members) {
    if (worktreePath && worktreeCreated && !(await removeEmpty(worktreePath))) kept.push(worktreePath)
  }
  if (kept.length > 0) log("team recovery kept member directories", { teamRunId, kept })
}
