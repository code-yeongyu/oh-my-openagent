import type { TeamModeConfig } from "../config"
import type { RuntimeState } from "../types"
import { removeMemberWorktrees } from "./member-worktrees"
import { transitionRuntimeState } from "./store"

export function isCreatingStateStuck(runtimeState: RuntimeState, now: number, creatingTimeoutMs: number): boolean {
  return runtimeState.status === "creating" && now - runtimeState.createdAt > creatingTimeoutMs
}

export async function markStuckCreatingTeamFailed(runtimeState: RuntimeState, config: TeamModeConfig): Promise<void> {
  await transitionRuntimeState(
    runtimeState.teamRunId,
    (currentRuntimeState) => ({
      ...currentRuntimeState,
      status: "failed",
    }),
    config,
  )
  await removeMemberWorktrees(runtimeState.members)
}
