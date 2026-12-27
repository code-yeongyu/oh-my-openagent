# src/features/boulder-state/ - Active Work Plan Re-exports

The boulder is the work plan that agents keep executing across sessions until it is complete. Every file here re-exports [`packages/boulder-state`](../../../../boulder-state/AGENTS.md), which documents the state model, plan parsing and stale-work handling. Change behavior there.

State lives in `<worktree root>/.omo/boulder.json`. It is gitignored and belongs to one worktree, so parallel worktrees do not share a plan.

| Consumer | Use |
|----------|-----|
| [`src/hooks/ulw-execute/`](../../hooks/ulw-execute) | Creates or resumes a work on `/ulw-execute` |
| [`src/hooks/atlas/`](../../hooks/atlas) | Continues the plan on idle and reuses `task_sessions` for the same top-level task |
| [`src/hooks/todo-continuation-enforcer/`](../../hooks/todo-continuation-enforcer) | Idle continuation |
| [`src/cli/boulder/`](../../cli/boulder) and `src/cli/run/continuation-state.ts` | Status output; keeps `run` open while a plan is active |

- `works` can hold several plans, and `active_work_id` selects the current one. The root-level fields mirror that work, so update state through the exported functions instead of editing one copy.
- Writes use a temp file and a rename, so a failed write does not truncate the file. There is no lock: two processes that read, change and write at the same time can lose an update.
