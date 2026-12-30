import { rm, stat } from "node:fs/promises"

import type { TeamModeConfig } from "../config"
import { log } from "../logger"
import { getRuntimeStateDir, resolveBaseDir } from "../team-registry/paths"
import type { RuntimeState } from "../types"
import { removeMemberWorktrees } from "./member-worktrees"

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

/** Recovery has nobody to answer to, so the directories it leaves are named in the log. */
export async function removeRecoveredWorktrees({ teamRunId, members }: RuntimeState): Promise<void> {
  const { kept, errors } = await removeMemberWorktrees(members)
  if (kept.length > 0) log("team recovery kept member directories", { teamRunId, kept })
  if (errors[0]) throw errors[0]
}
