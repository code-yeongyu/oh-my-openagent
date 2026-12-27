# src/shared/tmux/tmux-utils/ - Tmux Adapter Bindings

These files bind `packages/tmux-core` to the plugin: each wrapper passes in the plugin's logger, tmux path lookup, server health check and `runTmuxCommand`. The pane, window, session and layout logic is in [`packages/tmux-core`](../../../../../tmux-core/AGENTS.md); change it there.

| File | Purpose |
|------|---------|
| `adapter-deps.ts` | Shared dependency sets. The pane operations use `isTmuxPaneCompatible`, which also accepts cmux; window and session spawning use `isInsideTmux`. |
| `pane-*.ts`, `window-spawn.ts`, `session-*.ts`, `layout.ts` | Wrappers over the Core functions |
| `stale-session-sweep.ts` | Finds and removes `omo-agents` sessions whose process is gone |
| `stale-attach-pane-sweep.ts` | Finds and closes attach panes whose OpenCode server is gone. This logic is local, not in Core. |

## Rules

- Import from `src/shared/tmux` (`../tmux-utils.ts` lists the public functions). The `index.ts` in this directory exports only `killTmuxSessionIfExists`.
- Run tmux only through `runTmuxCommand`, and pass new dependencies through `adapter-deps.ts` so that tests do not need a tmux binary.
- Extend the existing sweeps instead of adding another one. A sweep kills sessions and panes, so it must match only names and titles that omo creates, and only when their owner is gone.
