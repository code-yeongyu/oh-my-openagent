# src/features/tmux-subagent/ - Tmux Panes for Subagent Sessions

`TmuxSessionManager` in `manager.ts` opens a pane for each subagent session and closes it when the session ends. It queries the real window state first, decides on actions, then executes them. Pane and layout commands come from [`src/shared/tmux/tmux-utils/`](../../shared/tmux/tmux-utils/AGENTS.md) and `packages/tmux-core`.

| Task | Location |
|------|----------|
| Session tracking, retries, deferred queue | `manager.ts` |
| Read the window state | `pane-state-querier.ts`, `pane-state-parser.ts` |
| Choose spawn, replace or close | `decision-engine.ts`, `spawn-action-decider.ts`, `spawn-target-finder.ts`, `oldest-agent-pane.ts` |
| Grid size and split limits | `grid-planning.ts`, `tmux-grid-constants.ts`, `pane-split-availability.ts` |
| Execute actions | `action-executor.ts` |
| Activation, idle and timeout checks | `polling-manager.ts` |
| Session event handlers | `session-created-handler.ts`, `session-deleted-handler.ts` |
| Sweep panes and sessions left by dead processes | `stale-tmux-resource-sweeper.ts` |

## Rules

- Run every tmux command through `runTmuxCommand`. Never spawn `tmux` directly, because that skips the shared retry, timeout and cmux handling.
- Team members are skipped (`shouldSkipSession`), because `team-layout-tmux` owns their panes. Do not remove that check, or two owners will close the same pane.
- `tmux.isolation` selects `inline` panes, a dedicated `window`, or a separate `session`. Test a change in all three.
- A new pane starts as a placeholder and attaches when it gets focus. In a cmux-compatible environment it counts as attached from the start. A pane that is never activated is closed after the session timeout.
- When there is no room, the session waits in a deferred queue that expires after 5 minutes.
- Keep the main pane above its minimum width. Split only the agent area.
