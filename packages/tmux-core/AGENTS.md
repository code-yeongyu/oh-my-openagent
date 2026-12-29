# tmux-core - Tmux Primitives (Core)

Runs tmux commands and manages panes, windows, sessions and layouts for the OpenCode adapter, `team-core` and `openclaw-core`. Adapters inject what this package must not decide: `getTmuxPath()`, `log` and the server-health check. The default `getTmuxPath` returns `null`, so a caller that forgets to inject it gets no pane.

| Area | Files in `src/` |
|------|-----------------|
| Command runner (retry, timeout, cmux redirect) | `runner.ts`, `cmux-detect.ts` |
| Pane lifecycle | `tmux-utils/pane-*.ts` |
| Sessions and windows | `tmux-utils/session-spawn.ts`, `session-kill.ts`, `window-spawn.ts`, `stale-session-sweep.ts` |
| Layout and environment | `tmux-utils/layout.ts`, `environment.ts`, `server-health.ts` |
| Server password hand-off | `pane-auth.ts` |

The OpenCode wiring is in `packages/omo-opencode/src/shared/tmux/tmux-utils/adapter-deps.ts`.

## Rules

- Never put `OPENCODE_SERVER_PASSWORD` in a tmux argument or command line. `pane-auth.ts` writes it to a 0600 file in a private directory and passes only the path; the pane shell reads the file once, deletes it, and fails closed if either step fails.
- Quote every value that reaches a pane command with the helpers in `pane-command.ts`, and escape titles with `escapeTmuxFormat`.
- Every spawn returns early unless tmux is enabled in config, the process is inside tmux or cmux, and the OpenCode server answers.
- In a cmux environment (`TMUX` contains `cmuxterm`, or `CMUX_SOCKET_PATH` is set without `TMUX`), commands go to `cmux __tmux-compat`.
- `TmuxIsolation` is `inline` (split the current window), `window` (`omo-agents`) or `session` (`omo-agents-<pid>`).
- `sweepStaleOmoAgentSessions()` kills only `omo-agents-<pid>` sessions whose owner process is dead, never the current process's own.
