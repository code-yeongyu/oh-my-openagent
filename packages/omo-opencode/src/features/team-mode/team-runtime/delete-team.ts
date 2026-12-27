import { rm } from "node:fs/promises"

import { removeMemberWorktrees } from "@oh-my-opencode/team-core/team-state-store/member-worktrees"
import type { TeamModeConfig } from "../../../config/schema/team-mode"
import { log } from "../../../shared/logger"
import type { BackgroundManager } from "../../background-agent/manager"
import type { TmuxSessionManager } from "../../tmux-subagent/manager"
import type { BackgroundTask } from "../../background-agent/types"
import { canVisualize, removeTeamLayout } from "../team-layout-tmux/layout"
import { sweepStaleTeamSessions } from "../team-layout-tmux/sweep-stale-team-sessions"
import { getRuntimeStateDir, resolveBaseDir } from "../team-registry/paths"
import { unregisterTeamSessionsByTeam } from "../team-session-registry"
import { listActiveTeams, loadRuntimeState, saveRuntimeState, transitionRuntimeState } from "../team-state-store/store"
import type { RuntimeState } from "../types"
import { DELETABLE_MEMBER_STATUSES } from "./shutdown-helpers"
import { unregisterTeamRunForSessionCleanup } from "./session-team-run-registry"

export type DeleteTeamResult = {
  removedWorktrees: string[]
  /** Member directories that team creation made and that still hold files; the user removes them. */
  keptWorktrees: string[]
  removedLayout: boolean
}

export type DeleteTeamDeps = {
  canVisualize: typeof canVisualize
  removeTeamLayout: typeof removeTeamLayout
  log: typeof log
}

export type DeleteTeamBackgroundManager = Pick<BackgroundManager, "getTasksByParentSession" | "cancelTask">

type MemberTaskCancellationResult = { success: boolean; taskId: string }
type MemberTaskCancellationResults = Map<string, MemberTaskCancellationResult[]>

export type DeleteTeamResult = {
  removedWorktrees: string[]
  keptWorktrees: { worktreePath: string; reason: string }[]
  removedLayout: boolean
}

const defaultDeleteTeamDeps: DeleteTeamDeps = {
  canVisualize,
  removeTeamLayout,
  log,
}

const DELETABLE_TEAM_STATUSES = new Set<RuntimeState["status"]>(["active", "shutdown_requested", "deleting", "deleted"])

const FORCE_DELETABLE_TEAM_STATUSES = new Set<RuntimeState["status"]>([
  ...DELETABLE_TEAM_STATUSES,
  "creating",
  "orphaned",
])

const FORCE_COMPLETABLE_MEMBER_STATUSES = new Set<RuntimeState["members"][number]["status"]>([
  "pending",
  "running",
  "idle",
])

const FORCE_BYPASS_DELETING_STATUSES = new Set<RuntimeState["status"]>(["creating", "orphaned"])

const ACTIVE_BACKGROUND_TASK_STATUSES = new Set(["pending", "running"])

export type { MemberTaskCancellationResults as TeamTaskCancellationResults }

function ignoreStaleTeamSessionSweepFailure(error: unknown): void {
  if (error instanceof Error) return
}

function getTeamBackgroundTasks(
  bgMgr: DeleteTeamBackgroundManager,
  runtimeState: RuntimeState,
): BackgroundTask[] {
  if (!runtimeState.leadSessionId) return []

  const teamMessageMarkerPrefix = `team-create:${runtimeState.teamRunId}:`
  return bgMgr
    .getTasksByParentSession(runtimeState.leadSessionId)
    .filter(
      (task) => task.teamRunId === runtimeState.teamRunId || task.parentMessageId?.startsWith(teamMessageMarkerPrefix),
    )
}

function extractMemberNameFromParentMessageId(parentMessageId: string | undefined, teamRunId: string): string | undefined {
  if (!parentMessageId) return undefined
  const prefix = `team-create:${teamRunId}:`
  if (!parentMessageId.startsWith(prefix)) return undefined
  return parentMessageId.slice(prefix.length)
}

function mapMemberTasks(runtimeState: RuntimeState, allTeamTasks: BackgroundTask[]): Map<string, BackgroundTask[]> {
  const memberTasks = new Map<string, BackgroundTask[]>()
  const memberTasksBySessionId = runtimeState.members
    .filter((member) => member.agentType !== "leader" && member.sessionId)
    .reduce((map, member) => {
      if (member.sessionId) map.set(member.sessionId, member.name)
      return map
    }, new Map<string | undefined, string>())
  
  for (const task of allTeamTasks) {
    // First try to match by sessionId
    const memberNameBySessionId = task.sessionId && memberTasksBySessionId.get(task.sessionId)
    if (memberNameBySessionId) {
      const tasks = memberTasks.get(memberNameBySessionId) || []
      tasks.push(task)
      memberTasks.set(memberNameBySessionId, tasks)
      continue
    }
    
    // Fallback: extract member name from parentMessageId
    const memberNameFromParentMessage = extractMemberNameFromParentMessageId(task.parentMessageId, runtimeState.teamRunId)
    if (memberNameFromParentMessage) {
      const tasks = memberTasks.get(memberNameFromParentMessage) || []
      tasks.push(task)
      memberTasks.set(memberNameFromParentMessage, tasks)
    }
  }
  return memberTasks
}

export async function deleteTeam(
  teamRunId: string,
  config: TeamModeConfig,
  tmuxMgr?: TmuxSessionManager,
  bgMgr?: DeleteTeamBackgroundManager,
  options?: { force?: boolean },
  deps: DeleteTeamDeps = defaultDeleteTeamDeps,
): Promise<DeleteTeamResult> {
  const runtimeState = await loadRuntimeState(teamRunId, config)
  const nonLeadMembers = runtimeState.members.filter((member) => member.agentType !== "leader")

  if (options?.force !== true && nonLeadMembers.some((member) => !DELETABLE_MEMBER_STATUSES.has(member.status))) {
    throw new Error("members still active")
  }

  const deletableTeamStatuses = options?.force === true ? FORCE_DELETABLE_TEAM_STATUSES : DELETABLE_TEAM_STATUSES
  if (!deletableTeamStatuses.has(runtimeState.status)) {
    throw new Error(`team cannot be deleted from '${runtimeState.status}'`)
  }

  if (bgMgr) {
    const teamTasks = getTeamBackgroundTasks(bgMgr, runtimeState)
    if (
      options?.force !== true &&
      teamTasks.some((task) => task.status !== undefined && ACTIVE_BACKGROUND_TASK_STATUSES.has(task.status))
    ) {
      throw new Error("members still active")
    }

    if (options?.force !== true) {
      return await deleteTeamResources(teamRunId, config, runtimeState, tmuxMgr, options, deps)
    }

    // Force delete: cancel tasks and track which members' tasks were rejected
    const memberTasks = mapMemberTasks(runtimeState, teamTasks)
    const cancellationResults = new Map<string, MemberTaskCancellationResult[]>()
    
    for (const [memberName, tasks] of memberTasks) {
      const results: MemberTaskCancellationResult[] = []
      for (const task of tasks) {
        const cancelled = await bgMgr.cancelTask(task.id, {
          source: "team-mode-delete",
          reason: `delete team ${teamRunId}`,
        }).catch(() => false)
        results.push({ success: cancelled, taskId: task.id })
      }
      cancellationResults.set(memberName, results)
    }
    
    return await deleteTeamResources(teamRunId, config, runtimeState, tmuxMgr, options, deps, cancellationResults)
  }

  return await deleteTeamResources(teamRunId, config, runtimeState, tmuxMgr, options, deps)
}

async function deleteTeamResources(
  teamRunId: string,
  config: TeamModeConfig,
  runtimeState: RuntimeState,
  tmuxMgr?: TmuxSessionManager,
  options?: { force?: boolean },
  deps: DeleteTeamDeps = defaultDeleteTeamDeps,
<<<<<<< HEAD
): Promise<DeleteTeamResult> {
=======
  cancellationResults?: Map<string, MemberTaskCancellationResult[]>,
): Promise<DeleteTeamResult> {
  // Member statuses that are considered "terminated" (safe to remove worktree)
  const TERMINATED_MEMBER_STATUSES = new Set(["completed", "errored", "cancelled", "interrupt"])
  // Member statuses that indicate the member has "ended" from the runtime's perspective
  const ENDED_MEMBER_STATUSES = new Set(["completed", "errored"])
  // Member statuses that are still "active" (worktree should be kept)
  const ACTIVE_MEMBER_STATUSES = new Set(["pending", "running", "idle", "shutdown_approved"])
  
>>>>>>> 463fda268a (fix(HAZ-357): preserve member worktree when cancelTask fails in team delete/rollback)
  if (options?.force === true) {
    await transitionRuntimeState(
      teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        members: currentRuntimeState.members.map((member) =>
          member.agentType === "leader" || !FORCE_COMPLETABLE_MEMBER_STATUSES.has(member.status)
            ? member
            : { ...member, status: "completed" },
        ),
      }),
      config,
    )
  }

  const deletableTeamStatuses = options?.force === true ? FORCE_DELETABLE_TEAM_STATUSES : DELETABLE_TEAM_STATUSES
  if (!deletableTeamStatuses.has(runtimeState.status)) {
    throw new Error(`team cannot be deleted from '${runtimeState.status}'`)
  }

  if (runtimeState.status !== "deleting" && runtimeState.status !== "deleted") {
    if (options?.force === true && FORCE_BYPASS_DELETING_STATUSES.has(runtimeState.status)) {
      const currentRuntimeState = await loadRuntimeState(teamRunId, config)
      if (currentRuntimeState.status !== "deleting" && currentRuntimeState.status !== "deleted") {
        await saveRuntimeState({ ...currentRuntimeState, status: "deleting" }, config)
      }
    } else {
      await transitionRuntimeState(
        teamRunId,
        (currentRuntimeState) =>
          currentRuntimeState.status === "deleting"
            ? currentRuntimeState
            : { ...currentRuntimeState, status: "deleting" },
        config,
      )
    }
  }

  const removedLayout = config.tmux_visualization && tmuxMgr !== undefined && deps.canVisualize()
  if (removedLayout) {
    const memberPaneIds = runtimeState.members.flatMap((member) =>
      member.agentType !== "leader" && member.tmuxPaneId ? [member.tmuxPaneId] : [],
    )

    const cleanupTarget = runtimeState.tmuxLayout
      ? {
          ...runtimeState.tmuxLayout,
          paneIds: memberPaneIds.length > 0 ? memberPaneIds : undefined,
        }
      : undefined

    if (options?.force === true) {
      try {
        await deps.removeTeamLayout(teamRunId, cleanupTarget, tmuxMgr)
      } catch (error) {
        deps.log("team delete layout cleanup failed", {
          teamRunId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    } else {
      await deps.removeTeamLayout(teamRunId, cleanupTarget, tmuxMgr)
    }
  }

<<<<<<< HEAD
  // Only directories team creation made; a member worktreePath that already existed is left alone (#11072).
  const worktrees = await removeMemberWorktrees(runtimeState.members, { stopOnError: true })
  if (worktrees.kept.length > 0) deps.log("team delete kept member directories", { teamRunId, kept: worktrees.kept })
  // The state stays, so that a later delete can finish.
  if (worktrees.errors[0]) throw worktrees.errors[0]
=======
  // Determine which members' worktrees to keep
  const removedWorktrees: string[] = []
  const keptWorktrees: { worktreePath: string; reason: string }[] = []
  
  // Build mapping of member to tasks for worktree decision
  const memberTasksMap = cancellationResults
    ? mapMemberTasks(runtimeState, getTeamBackgroundTasks(
        { getTasksByParentSession: () => [], cancelTask: async () => true } as never,
        runtimeState
      ))
    : new Map()

  for (const member of runtimeState.members) {
    if (member.agentType === "leader") continue
    
    const worktreePath = member.worktreeCreated
    if (!worktreePath) continue
    
    const tasksForMember = memberTasksMap.get(member.name) || []
    const cancellationResultsForMember = cancellationResults?.get(member.name) || []
    
    // Determine if this member's tasks/worktree should be kept
    let shouldKeepWorktree = false
    let keepReason = ""
    
    if (cancellationResults) {
      // Force delete mode: check cancellation results
      const allCancelled = cancellationResultsForMember.length > 0 
        ? cancellationResultsForMember.every(r => r.success)
        : true
      
      if (tasksForMember.length > 0) {
        // Member has tasks - check if all were successfully cancelled
        if (!allCancelled) {
          shouldKeepWorktree = true
          keepReason = "task cancellation refused or failed"
        }
      } else {
        // No tasks for this member - check runtime status
        if (ACTIVE_MEMBER_STATUSES.has(member.status)) {
          shouldKeepWorktree = true
          keepReason = `member status '${member.status}' without confirmed task termination`
        }
      }
    } else {
      // Non-force delete: check member status
      if (ACTIVE_MEMBER_STATUSES.has(member.status)) {
        shouldKeepWorktree = true
        keepReason = `member status '${member.status}'`
      }
    }
    
    if (shouldKeepWorktree) {
      keptWorktrees.push({ worktreePath, reason: keepReason })
      deps.log("kept member worktree during force delete", { teamRunId, memberName: member.name, path: worktreePath, reason: keepReason })
    } else {
      await removeWorktrees([worktreePath])
      removedWorktrees.push(worktreePath)
    }
  }

  // Also remove the team state directory
  const runtimeStateDir = getRuntimeStateDir(resolveBaseDir(config), teamRunId)
  await removeWorktrees([runtimeStateDir])
>>>>>>> 463fda268a (fix(HAZ-357): preserve member worktree when cancelTask fails in team delete/rollback)

  if (runtimeState.status !== "deleted") {
    await transitionRuntimeState(
      teamRunId,
      (currentRuntimeState) =>
        currentRuntimeState.status === "deleted" ? currentRuntimeState : { ...currentRuntimeState, status: "deleted" },
      config,
    )
  }

<<<<<<< HEAD
  await rm(getRuntimeStateDir(resolveBaseDir(config), teamRunId), { recursive: true, force: true })

=======
>>>>>>> 463fda268a (fix(HAZ-357): preserve member worktree when cancelTask fails in team delete/rollback)
  unregisterTeamSessionsByTeam(teamRunId)
  unregisterTeamRunForSessionCleanup(teamRunId)

  const activeTeams = await listActiveTeams(config)
  sweepStaleTeamSessions(new Set(activeTeams.map((team) => team.teamRunId))).catch(ignoreStaleTeamSessionSweepFailure)

<<<<<<< HEAD
  return { removedWorktrees: worktrees.removed, keptWorktrees: worktrees.kept, removedLayout }
=======
  return { removedWorktrees, keptWorktrees, removedLayout }
>>>>>>> 463fda268a (fix(HAZ-357): preserve member worktree when cancelTask fails in team delete/rollback)
}
