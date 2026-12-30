# team-core - Team-Mode Domain Primitives (Core)

Harness-neutral registry, mailbox, tasklist, state store, worktree and tmux layout for agent teams. The [OpenCode team mode](../omo-opencode/src/features/team-mode/AGENTS.md) and [`senpi-task`](../senpi-task/src/team/AGENTS.md) build on it. `account-core` and `omo-senpi` also reuse the file lock.

| Area | Directory in `src/` | Owns |
|------|---------------------|------|
| Registry | `team-registry/` | Finding, loading and validating `config.json`; path containment |
| Mailbox | `team-mailbox/` | Send, unread polling, delivery reservations, acknowledgement, consumer lease |
| Tasklist | `team-tasklist/` | Task CRUD, atomic claims, dependencies, status transitions |
| State store | `team-state-store/` | Runtime `state.json`, file locks, resume and stale-run cleanup |
| Worktree | `team-worktree/` | Per-member git worktrees |
| tmux layout | `team-layout-tmux/` | Focus and grid panes, stale session sweep |

## On-disk layout

omo-desktop reads these files, so the paths and the schemas in `src/types.ts` are an external contract.

| File | Content |
|------|---------|
| `<base>/teams/<name>/config.json`, `<project>/.omo/teams/<name>/config.json` | Team spec; the project one wins on a name collision |
| `<base>/runtime/<teamRunId>/state.json` | `RuntimeStateSchema` |
| `<base>/runtime/<teamRunId>/tasks/<id>.json` | `TaskSchema`; `<id>` is decimal |
| `<base>/runtime/<teamRunId>/inboxes/<member>/<messageId>.json` | Unread message, `MessageSchema` |
| the same directory: `.delivering-<messageId>.json`, `processed/<messageId>.json` | A message being delivered; an acknowledged one. Neither is unread. |
| `<base>/worktrees/<teamRunId>/<member>/` | Member worktree |

`<base>` is `team_mode.base_dir`, else the omo home (`~/.omo`, or `OMO_HOME`). Senpi teams use `<stateDir>/teams`, where `<stateDir>` is `resolveStateDir(config)` from `packages/senpi-task/src/store/state-dir.ts`; its task records are described in [`senpi-task`](../senpi-task/AGENTS.md).

For external readers:

- A state member carries `name`, `agentType`, `status` and optional `sessionId`, `subagent_type`, `category`, `model` and `worktreePath`. `model` uses `providerID` and `modelID`, unlike a senpi task record. Leave absent optional fields absent; never infer them.
- `createdAt`, `updatedAt` and `timestamp` are epoch milliseconds.
- Deduplicate message history by `messageId`.
- A tasklist id is not a senpi `st_*` task id.

## Rules

- Build every runtime path with the helpers in `team-registry/paths.ts`. They reject separators and `..` in a name, which keeps team files inside the base directory.
- Write state atomically and hold the lock from `team-state-store/locks.ts` for claims and transitions.
- `worktreeCreated` records the topmost directory that team creation made. Teardown goes through `removeMemberWorktrees`: it is removed with its contents only when it is the member's own `worktreePath`. When parents were made with it, another team can work in them, so only empty directories go (#18263), and the caller is told which member directories stayed. No record means nobody knows who made the path, so nothing is removed (#11072). A file or a link in the place of a made directory stays. Recovery of an interrupted team removes only a member's own directory, and only when it is empty. Two members on the same or nested paths are not told apart (#18270).
- `AGENT_ELIGIBILITY_REGISTRY` decides which agents may join: `sisyphus`, `atlas` and `sisyphus-junior` are eligible, `hephaestus` is conditional, and hard-rejected agents fail at parse time.

## QA

```sh
bun run --cwd packages/team-core typecheck
bun run --cwd packages/team-core test
```

`team-layout-tmux/live-tmux-smoke.test.ts` drives a real tmux only with `OMO_LIVE_TMUX=1`.
