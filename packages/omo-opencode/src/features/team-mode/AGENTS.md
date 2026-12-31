# src/features/team-mode/ - Multi-Agent Teams

Team mode runs several agent sessions with a shared mailbox and task list, and optionally a tmux layout. It is off by default (`team_mode.enabled`), and OpenCode must be restarted after a change. User docs: [`docs/guide/team-mode.md`](../../../../../docs/guide/team-mode.md).

[`packages/team-core`](../../../../team-core/AGENTS.md) owns the registry, mailbox, task list, state store, locks, tmux layout, config schema and eligibility registry. The directories here with the same names are re-exports. This directory owns session spawning, the `team_*` tools and session lookup.

## Where to look

| Task | Location |
|------|----------|
| Create, status, shutdown, delete | [`team-runtime/`](team-runtime/AGENTS.md) |
| Tool definitions | `tools/`, registered in `src/plugin/tool-registry-team-tools.ts` |
| Message delivery to a live session | `tools/messaging-live-delivery*.ts` |
| Session to team lookup | `team-session-registry.ts` |
| Caller as team lead | `resolve-caller-team-lead.ts` |
| Config fields, limits and defaults | `packages/team-core/src/config.ts` |
| Member schema and eligibility | `packages/team-core/src/types.ts` |
| Tool access per role | `src/hooks/team-tool-gating/` |
| Status and mailbox injection | `src/hooks/team-mode-status-injector/`, `src/hooks/team-mailbox-injector/` |
| Team reactions to session events | `src/hooks/team-session-events/`, wired in `src/plugin/event-team-handlers.ts` |

## Members

- `kind: "subagent_type"` names an agent directly. `kind: "category"` runs sisyphus-junior with the category's model and requires a `prompt`.
- Sisyphus, atlas, sisyphus-junior and hephaestus can be members.
- Oracle, explore, multimodal-looker, metis, momus and prometheus are rejected when the spec is parsed, because they cannot write to a mailbox. They also cannot create a team. Use `task` for them.

## Storage

All paths are under `base_dir`, which defaults to the omo home (`~/.omo`):

```
teams/{name}/config.json                       user team spec
runtime/{teamRunId}/state.json                 run state
runtime/{teamRunId}/inboxes/{member}/          one JSON file per message, acknowledged ones in processed/
runtime/{teamRunId}/tasks/{id}.json            tasks, with claim locks in tasks/claims/
```

Project specs are in `<project>/.omo/teams/{name}/config.json` and win over a user spec with the same name.

## Invariants

- Call `registerTeamSession()` as soon as a member's session id is known. Hooks must call `lookupTeamSession()` before `loadRuntimeState()`, because the stored state lags behind a spawn.
- Change run state only through `team-state-store/`, which takes the lock and writes atomically.
- Members cannot create teams. `team-tool-gating` rejects `team_create` from any session that is already in a team.
- `team_shutdown_request` and `team_delete` are for the lead only. The lead or the target member can approve or reject a shutdown. Only the lead can broadcast to `*`.
- A sent message is stored in the inbox first and then delivered live if possible. The recipient acknowledges it separately, so do not treat a successful send as read.
- A member's `worktreePath` is created as a plain directory. Team creation does not run `git worktree add`.
- Remove member directories only through `removeMemberWorktrees` in team-core, which knows what team creation made (`worktreeCreated`). A `worktreePath` that already existed belongs to the user (#11072).
- When the user asks for team mode, do not substitute `task` for the `team_*` tools.
