# OpenCode background tasks

Trace `BackgroundManager` in `manager.ts` for OpenCode. OmO Native uses the separate Senpi task engine. `types.ts` defines the task statuses: `pending`, `running`, `completed`, `error`, `cancelled`, `interrupt`. Polling is not a status.

## Launch and admission

1. `launch` registers the pending task and first attempt, then queues it by concurrency key. See `subagent-spawn-limits.ts` for per-parent limits and `attempt-lifecycle.ts` for retry attempts.
2. `getRawConcurrencyKeyFromInput` uses `providerID/modelID` or the agent when no model is specified. `concurrency.ts` checks model overrides before provider limits, then the configured default or 5. A provider override groups models without individual overrides. Zero means unlimited.
3. `processKey` waits for admission, then calls the manager's own `startTask`. That method creates the child session, records its running state and starts polling. Check slot release on errors and cancellation as well as completion.

`spawner.ts` defines `SpawnerContext` and separate `createTask`, `startTask` and `resumeTask` functions. Do not confuse them with the manager methods. The standalone helpers use `spawner/task-record.ts` and `spawner/task-prompt-body.ts`. The manager also uses the fallback helpers from `spawner/fallback-agent.ts` via `spawner.ts` and the tmux callback in `spawner/tmux-callback-invoker.ts`.

## Completion and parent notification

Two paths can call `tryCompleteTask`; neither waits for the other:

- `session-idle-event-handler.ts` defers early idle events until the task is 5 seconds old, checks output and unfinished todos, and excludes team runs from idle auto-completion.
- `pollRunningTasks` in `manager.ts` checks statuses every 3 seconds (`constants.ts`). Active sessions keep running. Terminal statuses go directly to completion. Idle or missing statuses in a successful status response require valid output and no unfinished todos for normal completion. `task-poller.ts` handles stale interruption and pruning, not the polling timer.

Keep the running-state guard and parent notification reservation in `tryCompleteTask`. The reservation covers child teardown before `notifyParentSession` can queue a wake through `parent-wake-notifier.ts`. `task-history.ts` updates entries by task ID and bounds history per parent.

## Recovery and shutdown

- `fallback-retry-handler.ts` selects a fallback provider and schedules a retry attempt. `loop-detector.ts` tracks repeated calls. `compaction-aware-message-resolver.ts` resolves results across compaction.
- `process-cleanup.ts`: `OMO_DISABLE_PROCESS_CLEANUP=1` disables exception and rejection logging listeners, not shutdown signal handlers.
