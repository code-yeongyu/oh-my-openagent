# src/features/claude-tasks/ - Task Files

This directory stores the tasks behind `task_create`, `task_get`, `task_list` and `task_update`. The tools are in `src/tools/task/` and register only when `experimental.task_system` is on. `types.ts` holds the strict `TaskSchema`.

## Storage

- Each task is one `T-<uuid>.json` file.
- The default directory is `tasks/<list id>/` in the OpenCode config directory. `sisyphus.tasks.storage_path` replaces the whole path.
- The list id comes from `ULTRAWORK_TASK_LIST_ID`, then `CLAUDE_CODE_TASK_LIST_ID`, then `sisyphus.tasks.task_list_id`, then the name of the working directory. Two projects with the same directory name share a list unless one of these is set.
- `readJsonSafe` returns `null` for a missing, unreadable or invalid file.

## Locking

- Hold the lock from `acquireLock()` only for the atomic task-file write. The OpenCode todo sync runs after release.
- `acquireLock()` waits out contention, 5 seconds by default (`OMO_TASK_LOCK_WAIT_TIMEOUT_MS`). Check `acquired`: it is `false` once the wait runs out.
- A lock older than 30 seconds is reclaimed as stale, whatever the wait budget.
