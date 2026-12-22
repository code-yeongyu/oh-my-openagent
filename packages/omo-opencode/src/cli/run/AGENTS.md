# src/cli/run/ - Non-Interactive Session Launcher

`runner.ts` implements `oh-my-opencode run <message>`: load config, resolve the agent and model, connect to a server, create or resume a session, subscribe to events, send the prompt, then poll until the session is done.

## Where to look

| Task | Location |
|------|----------|
| Agent choice | `agent-resolver.ts`, then `runnable-agent-resolver.ts` for what the server actually offers |
| Server start or attach (`--port`, `--attach <url>`) | `server-connection.ts`, `opencode-binary-resolver.ts` |
| New or resumed session (`--session-id`) | `session-resolver.ts` |
| Event stream and terminal output | `event-stream-processor.ts`, `event-handlers.ts`, `output-renderer.ts` |
| Completion | `poll-for-completion.ts`, `completion.ts`, `continuation-state.ts` |
| `--on-complete` command | `on-complete-hook.ts` |

## Behavior to preserve

- Agent priority is `--agent`, then `OPENCODE_DEFAULT_AGENT`, then `default_run_agent`, then sisyphus. A disabled agent falls back to the first enabled core agent.
- The run sets `OPENCODE_CLI_RUN_MODE=true` and denies the `question` tool, because nobody can answer.
- The prompt goes through `dispatchInternalPrompt`. An ambiguous error after dispatch may still have been accepted, so the runner keeps polling instead of failing.
- A run is complete only when the main session is idle, todos are completed or cancelled, no continuation or background-task marker is active, all descendant sessions are idle, and no boulder continuation is active.
- A `session.error` ends the run only if the session stays idle for several polls, because runtime fallback can revive it (#3745).
- Exit codes are 0 for success, 1 for an error and 130 for an interrupt or abort.
- With `--json`, stdout carries only the result object. Everything else goes to stderr.
