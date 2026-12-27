import { removeMemberWorktrees } from "@oh-my-opencode/team-core/team-state-store/member-worktrees"
import type { TeamModeConfig } from "../../../config/schema/team-mode"
import type { BackgroundManager } from "../../background-agent/manager"
import type { TmuxSessionManager } from "../../tmux-subagent/manager"
import { removeTeamLayout } from "../team-layout-tmux/layout"
import { unregisterTeamSessionsByTeam } from "../team-session-registry"
import { loadRuntimeState, transitionRuntimeState } from "../team-state-store/store"
import { unregisterTeamRunForSessionCleanup } from "./session-team-run-registry"

type SpawnedMemberResource = {
  taskId?: string
  worktreePath?: string
  worktreeCreated?: string
}

export type CleanupTeamRunResourcesKeptWorktree = {
  worktreePath: string
  reason: string
}

export type CleanupTeamRunResourcesReport = {
  cancelledTaskIds: string[]
  removedLayout: boolean
  removedWorktrees: string[]
  keptWorktrees: CleanupTeamRunResourcesKeptWorktree[]
  errors: string[]
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function getLayoutCleanupTarget(runtimeState: Awaited<ReturnType<typeof loadRuntimeState>>) {
  if (!runtimeState.tmuxLayout) return undefined
  if (runtimeState.tmuxLayout.paneIds && runtimeState.tmuxLayout.paneIds.length > 0) {
    return runtimeState.tmuxLayout
  }

  const paneIds = runtimeState.members.flatMap((member) => {
    const ids = [member.tmuxPaneId, member.tmuxGridPaneId].filter((paneId): paneId is string => Boolean(paneId))
    return member.agentType === "leader" ? [] : ids
  })

  return paneIds.length > 0 ? { ...runtimeState.tmuxLayout, paneIds } : runtimeState.tmuxLayout
}

export async function cleanupTeamRunResources(args: {
  teamRunId: string
  config: TeamModeConfig
  resources: SpawnedMemberResource[]
  bgMgr: BackgroundManager
  tmuxMgr?: TmuxSessionManager
  createdLayout: boolean
}): Promise<CleanupTeamRunResourcesReport> {
  const cleanupReport: CleanupTeamRunResourcesReport = {
    cancelledTaskIds: [],
    removedLayout: false,
    removedWorktrees: [],
    keptWorktrees: [],
    errors: [],
  }

  for (const resource of [...args.resources].reverse()) {
    if (resource.taskId) {
      try {
        const cancelled = await args.bgMgr.cancelTask(resource.taskId, {
          source: "team-create-rollback",
          reason: "creating_rollback",
          skipNotification: true,
        }).catch(() => false)
        
        if (cancelled) {
          cleanupReport.cancelledTaskIds.push(resource.taskId)
        } else {
          // Task cancellation was refused or failed
          if (resource.worktreeCreated) {
            cleanupReport.keptWorktrees.push({
              worktreePath: resource.worktreeCreated,
              reason: "task cancellation refused or failed during create rollback",
            })
          }
        }
      } catch (cancelError) {
        // Cancellation threw - don't remove worktree
        if (resource.worktreeCreated) {
          cleanupReport.keptWorktrees.push({
            worktreePath: resource.worktreeCreated,
            reason: `task cancellation threw: ${normalizeError(cancelError).message}`,
          })
        }
        cleanupReport.errors.push(`cancel ${resource.taskId}: ${normalizeError(cancelError).message}`)
      }
    }
<<<<<<< HEAD
=======

    // Only what creation made: a worktreePath that already existed is the user's, never ours to remove (#11072).
    // Also, if the task wasn't cancelled (refused or threw), keep the worktree.
    if (resource.worktreeCreated) {
      // Check if we already added this to keptWorktrees due to failed cancellation
      const alreadyKept = cleanupReport.keptWorktrees.some(k => k.worktreePath === resource.worktreeCreated)
      
      if (!alreadyKept) {
        try {
          await rm(resource.worktreeCreated, { recursive: true, force: true })
          cleanupReport.removedWorktrees.push(resource.worktreeCreated)
        } catch (cleanupError) {
          cleanupReport.errors.push(`worktree ${resource.worktreeCreated}: ${normalizeError(cleanupError).message}`)
          // Keep it if we couldn't remove it
          cleanupReport.keptWorktrees.push({
            worktreePath: resource.worktreeCreated,
            reason: `removal failed: ${normalizeError(cleanupError).message}`,
          })
        }
      }
    }
>>>>>>> 463fda268a (fix(HAZ-357): preserve member worktree when cancelTask fails in team delete/rollback)
  }

  const worktrees = await removeMemberWorktrees(args.resources)
  cleanupReport.removedWorktrees.push(...worktrees.removed)
  cleanupReport.keptWorktrees.push(...worktrees.kept)
  cleanupReport.errors.push(...worktrees.errors.map((error) => `worktree: ${error.message}`))

  if (args.createdLayout && args.tmuxMgr) {
    try {
      const runtimeState = await loadRuntimeState(args.teamRunId, args.config)
      await removeTeamLayout(args.teamRunId, getLayoutCleanupTarget(runtimeState), args.tmuxMgr)
      cleanupReport.removedLayout = true
    } catch (layoutError) {
      cleanupReport.errors.push(`layout ${args.teamRunId}: ${normalizeError(layoutError).message}`)
    }
  }

  await transitionRuntimeState(
    args.teamRunId,
    (runtimeState) => ({ ...runtimeState, status: "failed" }),
    args.config,
  ).catch((transitionError) => {
    cleanupReport.errors.push(`state ${args.teamRunId}: ${normalizeError(transitionError).message}`)
    return undefined
  })

  unregisterTeamSessionsByTeam(args.teamRunId)
  unregisterTeamRunForSessionCleanup(args.teamRunId)

  return cleanupReport
}
