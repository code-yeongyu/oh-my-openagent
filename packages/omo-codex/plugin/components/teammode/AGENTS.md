# teammode: Codex team skill and thread-title hook

Two deliverables share this directory:

- A `PostToolUse` hook on `create_thread` that reminds Codex to set a real thread title. If the response has only a `pendingWorktreeId`, it warns not to bind the thread or send the member bootstrap yet.
- The `teammode` skill, in which the main session leads a named team of Codex workers through the `team.mjs` controller. The main session is always the leader.

## Where to look

| Task | Location |
|------|----------|
| Hook logic and reminder text | `src/codex-hook.ts`; `plugin/test/teammode-thread-title.test.mjs` pins the strings |
| Leader protocol | `skills/teammode/SKILL.md`; `plugin/test/teammode-*.test.mjs` pin its contracts |
| Controller CLI | `skills/teammode/scripts/team.mjs` |
| `team.json` shape, locking, member rules | `skills/teammode/scripts/team-state.mjs` |
| Transport rules | `skills/teammode/scripts/team-transport.mjs` |
| Branches, worktrees, merges | `skills/teammode/scripts/team-worktree.mjs` |
| Member guide and bootstrap text | `skills/teammode/scripts/team-guide.mjs` |

Edit the skill here. `plugin/skills/teammode/` is a generated copy that the build overwrites.

## Transports

- A team uses one transport, fixed at `init`. The skill prefers `multi_agent_v2` and falls back to `codex_app`, but the CLI defaults to `codex_app` when `--transport` is omitted, so pass it explicitly.
- The leader announces the chosen route to the user before `init`. If neither tool set exists, it says teammode is unavailable and uses plain subagents without creating team state.
- On `multi_agent_v2`, a member is a flat `spawn_agent` agent at `/root/<task_name>`. V2 has no spawn-time working directory, so create worktrees before spawning. It has no archive operation; the team state is the archive.
- On `codex_app`, a member is a real app thread bound with `bind-thread`. An in-process subagent is never a substitute.
- `bind-agent` and `bind-thread` fail on the wrong transport before writing anything. `bind-agent` accepts only the member's own agent path.

## State invariants

- Every mutating command must run inside `withTeamLock` and re-read state before writing. "team state is locked by ..." means the mutation did not happen; retry, or inspect `.team.lock/owner.json` after a crash.
- Binding needs at least two members. Focus and name must be unique, and so must the task name on V2 or the thread title on `codex_app`.
- `validateTeam` accepts the current schema version and migrates version 2; it rejects anything else.
- Pass `--session <leader thread id>` to `init`, or members on `codex_app` cannot report back. Re-running `init` changes nothing, and it fails if the requested transport differs.
- Team directories are guarded against symlinks and path escapes, and member worktrees are confined to `<team dir>/worktrees/<memberId>`. Keep those checks.

## Worktrees and archive

- The first `worktree-add` turns on worktree mode for the whole team, so it can be decided mid-run when files collide.
- Compare worktree paths with `samePath` (`realpathSync`). Plain `resolve()` misses Windows short names and makes a repeat `git worktree add` fail.
- `integrate` lands member branches with merge commits only; never squash or rebase. A conflict leaves the tree mid-merge for the leader to resolve and rerun.
- "Ambiguous Codex thread id" from `codex_app.set_thread_archived` blocks archiving that app thread, not the team state. Record it with `archive --note`, never claim the thread was archived, and never delete team state before evidence is copied or the user accepts the loss.

## Constraints

- The controller scripts use Node builtins only and must run under Node and Bun on all three operating systems.
- The hook must print nothing for unrelated tools and malformed payloads, and must never block a turn.
- Member traffic is in English.
- Tests: `npm test` (`bun test`), plus `plugin/test/teammode-*.test.mjs` after a plugin build.
