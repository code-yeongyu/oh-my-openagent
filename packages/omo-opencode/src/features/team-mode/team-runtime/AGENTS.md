# team-runtime/ - Team Lifecycle

This directory implements what the lifecycle tools in `../tools/` call: spawning members, state transitions, shutdown and cleanup.

| Task | Location |
|------|----------|
| Create a run | `create.ts` (`createTeamRun`) |
| Roll back a failed create | `cleanup-team-run-resources.ts` |
| Status | `status.ts` |
| Shutdown request, approval, rejection | `shutdown.ts`, `shutdown-helpers.ts` |
| Delete, including `force` | `delete-team.ts` |
| Delete this process's teams on plugin shutdown | `session-cleanup.ts`, `session-team-run-registry.ts` |
| Resolve a member to an agent and model | `resolve-member.ts` |
| Start the tmux layout | `activate-team-layout.ts` |

## Rules

- A failed create must clean up everything it acquired. Record each new kind of resource so that `cleanupTeamRunResources` can release it and list it in the `cleanupReport` of `TeamRunCreateError`. A cleanup step that fails must not stop the steps after it.
- Register each member's session in `../team-session-registry.ts` as soon as its id is known. `create.ts` does this both in `onSessionCreated` and after waiting for the id.
- Pass `teamRunId` and `suppressTmuxSpawn` to the background manager when launching a member. Without `teamRunId`, an idle member is completed automatically. `suppressTmuxSpawn` leaves the member's pane to the team layout.
- Members launch in parallel up to `max_parallel_members`, and creation fails after `max_wall_clock_minutes`.
- A run becomes `active` only after every member has a session (`assertNoUnresolvedTeamMembers`).
- Write durable state through `../team-state-store/`, never directly.
- Without `force`, delete refuses while members or their background tasks are active.
