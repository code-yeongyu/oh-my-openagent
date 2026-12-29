# Claude Code hooks compatibility

Runs the hooks declared in Claude Code `settings.json` files on OpenCode events.

## Event mapping

| Claude Code hook | OpenCode event | Files |
|---------|---------------|-------|
| `PreToolUse` | `tool.execute.before` | `pre-tool-use.ts`, `handlers/tool-execute-before-handler.ts` |
| `PostToolUse` | `tool.execute.after` | `post-tool-use.ts`, `handlers/tool-execute-after-handler.ts` |
| `UserPromptSubmit` | `chat.message` | `user-prompt-submit.ts`, `handlers/chat-message-handler.ts` |
| `Stop` | `event` (`session.idle`) | `stop.ts`, `handlers/session-event-handler.ts` |
| `PreCompact` | `experimental.session.compacting` | `pre-compact.ts`, `handlers/pre-compact-handler.ts` |

The config parser also accepts `Notification`, `SessionStart`, `SessionEnd`, `SubagentStart`, `SubagentStop`, `PostToolUseFailure` and `PermissionRequest`, but nothing here executes them.

## Configuration

- Hook definitions are concatenated, not overridden, from the user Claude config directory's `settings.json`, then the project's `.claude/settings.json` and `.claude/settings.local.json`, then plugin hooks (`config.ts`).
- `disabledHooks` comes from `opencode-cc-plugin.json` in every OpenCode config directory and in the project's `.opencode/` (`config-loader.ts`). Project settings win over user settings, and a later list replaces an earlier one for the same event.
- `disabledHooks` patterns are regular expressions matched against the hook identifier: the text after the last `/` in the command, or the full URL for an HTTP hook.
- Both loaders cache for 30 s and use `process.cwd()` in the key.

```json
{ "disabledHooks": { "PreToolUse": ["bash-forever", "^dangerous-"] } }
```

## Behavior to preserve

- `PreToolUse` decisions are `allow`, `deny` or `ask`; legacy `approve` and `block` map to `allow` and `deny`. Exit code 2 means deny and exit code 1 means ask. The first deny or ask ends the chain.
- A `Stop` hook's block is ignored when the session ended with an error or was interrupted.
- Command hooks run through zsh on macOS and Linux, with bash as the fallback (`plugin-config.ts`, `dispatch-hook.ts`).

## Security rules

- HTTP hooks must use HTTPS. Plain HTTP is allowed only for localhost. Redirects are not followed, so a hook cannot be moved to another origin or protocol (`execute-http-hook.ts`).
- HTTP headers expand only the variables listed in the hook's `allowedEnvVars`. Any other variable expands to an empty string.
- Plugin-supplied hooks are limited to the MCP environment allowlist (`applyMcpEnvAllowlist` in `config.ts`). For command hooks this scrubs the child environment.
