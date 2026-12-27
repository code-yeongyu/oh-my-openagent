# OpenCode `call_omo_agent`

Use this tool for `explore` lookups. Use `task` for category selection, skill loading or other agents. `agent-resolver.ts` returns the allowlist in `constants.ts`; `tools.ts` normalizes the agent name, checks disabled agents and requires `run_in_background`.

`resolveModelAndFallbackChain` in `tools.ts` checks an agent model override, then its configured category model, then the first default fallback. Configured fallback models take precedence over the default chain. `gateDelegatedRoute` checks the route against allowed providers before either executor runs.

## Background

`tools.ts` rejects `session_id` in background mode. `background-executor.ts` resolves parent context using `getMessageDir` from `message-dir.ts`, then calls `BackgroundManager.launch`. It waits up to 30 seconds for a session ID, not for completion. The launch response can report `pending`.

## Synchronous

1. `session-creator.ts` provides `createOrGetSession`: validate an existing `session_id` or create a child. `tools.ts` reserves a spawn only for a new session.
2. `sync-executor.ts` calls `dispatchInternalPrompt` in sync mode. A failure after dispatch can be ambiguous; wait for completion if the prompt might already have been accepted.
3. `completion-poller.ts` implements `waitForCompletion`. It polls every 500 ms. Idle or absent status requires a nonzero message count followed by three unchanged counts. With no activity and no messages, it reports an acceptance failure after 30 seconds. The overall polling limit is 5 minutes.
4. `message-processor.ts` implements `processMessages`. It sorts assistant and tool messages by creation time and uses `consumeNewMessages` to extract only fresh output, including reasoning and tool results. Do not read only the last assistant message.

`sync-executor.ts` appends session metadata to the response. It releases the reservation in `finally`. It hands back newly created sessions and requests abort when the client supports it. Continued sessions stay open.
