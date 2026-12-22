# src/openclaw/ - External Notifications and Replies

OpenClaw sends session events to a webhook or shell command, and can inject Discord or Telegram replies back into a tmux pane. Every non-test file here re-exports [`packages/openclaw-core`](../../../openclaw-core/AGENTS.md). Change behavior there, and import Core modules that have no file here from `@oh-my-opencode/openclaw-core/*`.

## OpenCode wiring

| Where | What |
|-------|------|
| `src/testing/create-plugin-module.ts` | Calls `initializeOpenClaw()` at startup when the `openclaw` config section exists |
| `src/plugin/event-session-lifecycle.ts`, `src/plugin/event.ts` | Dispatch created events for main sessions, and deleted and idle events |
| `src/create-managers.ts`, `src/plugin/tool-registry-core-tools.ts` | Dispatch `session.created` for subagent sessions |
| `src/config/schema/openclaw.ts` | Config schema |

## Behavior

- `initializeOpenClaw()` starts the reply listener only when OpenClaw is enabled and a Discord or Telegram bot token is set. Otherwise it stops a listener that is already running.
- The listener is a detached process that outlives the plugin. Its PID, state, config and log are in `openclaw/state/` in the omo home.
- Each raw event is tried first by its own name, then by its alias: `session-start`, `session-end` or `stop`.
- Instructions and shell commands use `{{name}}` placeholders. The variable list is in `packages/openclaw-core/src/index.ts`.

## Security

- Webhook URLs must use HTTPS, except on localhost.
- Discord replies are accepted only from `authorizedDiscordUserIds`. An empty list accepts nobody. Telegram has no per-user list: any sender in the configured `telegramChatId` is accepted.
- Replies are sanitized and rate limited before they are typed into a pane. A reply is keyboard input to a live session, so never bypass these checks.
- Keep tokens out of logs and error messages.
