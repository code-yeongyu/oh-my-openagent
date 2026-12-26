# src/hooks/ - OpenCode lifecycle hooks

Each hook is a directory (or a top-level `*.ts` file) that exports a `createXXXHook(deps)` factory. The factory returns an object keyed by OpenCode event name. Hooks are created by the composers in `src/plugin/hooks/` and called from the handlers in `src/plugin/`.

## Two separate wirings

Creating a hook does not run it. A hook works only when both of these exist:

1. A composer creates it: `create-session-hooks.ts`, `create-tool-guard-hooks.ts`, `create-transform-hooks.ts`, `create-continuation-hooks.ts` or `create-skill-hooks.ts`. The composer's return object is the authoritative list of hooks in that tier.
2. A handler calls it by name. The handlers contain explicit call lists, so invocation order is the order of those lines, not the registration order in the composer.

| OpenCode event | Call list |
|------|-----------|
| `event` | `src/plugin/event-hook-dispatcher.ts` |
| `chat.message` | `src/plugin/chat-message.ts` |
| `tool.execute.before` / `tool.execute.after` | `src/plugin/tool-execute-before.ts`, `src/plugin/tool-execute-after.ts` |
| `command.execute.before` | `src/plugin/command-execute-before.ts` |
| `experimental.chat.messages.transform` | `MESSAGES_TRANSFORM_HOOKS` in `src/plugin/messages-transform.ts` |
| `experimental.session.compacting` and autocontinue | `src/plugin/session-compacting.ts` |
| `tool.definition` | `src/plugin/tool-definition.ts` |

A tier name says which composer owns the hook, not which event it uses. For example, `keywordDetector` is in the Transform tier but runs on `chat.message`.

## Adding a hook

1. Create `src/hooks/{name}/index.ts` and export the factory from `src/hooks/index.ts`.
2. Add the name to `HookNameSchema` in `src/config/schema/hooks.ts`. `disabled_hooks` accepts any string, so a name missing from the enum is not reported at load time.
3. Create it in the matching composer, guarded by `isHookEnabled(name)` and `safeHook(...)`.
4. Add the call to every handler whose event the hook implements.
5. If it owns timers or process-wide state, return `dispose` and add it to `disposeCreatedHooks` in `src/create-hooks.ts`. Only hooks listed there are disposed.
6. Add a co-located `*.test.ts` in the given/when/then style.

## Error handling

- `safeHook` protects creation only. It does not wrap the returned handlers.
- `event` calls and `messages.transform` calls are isolated per hook, so one failure does not stop the rest. `btwSideContextInjector` is marked `fatal` and is the exception.
- `tool.execute.before` is not isolated. Throwing is how a guard blocks a tool call, and it also skips every later hook in the list.
- `tool.execute.after` catches errors around the whole list. A throwing hook does not fail the tool call, but every later hook is skipped.

## Gates that make a hook absent

- `preemptiveCompaction` needs `experimental.preemptive_compaction`.
- `modelFallback` needs `model_fallback`. When `runtime_fallback` is enabled, it takes over from model-fallback in both `src/plugin/event-model-fallback.ts` and `src/plugin/chat-message.ts`.
- `goal` needs `goal.enabled`. `interactiveBashSession` needs tmux integration.
- `monitorStatusInjector` needs `monitor.enabled`.
- `sessionNotification` is skipped when an external notifier plugin is detected, unless `notification.force_enable` is set.
- `directoryAgentsInjector` is disabled when OpenCode itself injects AGENTS.md (`OPENCODE_NATIVE_AGENTS_INJECTION_VERSION`).
- `teamModeStatusInjector`, `teamMailboxInjector` and the four `team-session-events/` handlers need `team_mode.enabled` and have no `disabled_hooks` name. `src/plugin/event-team-handlers.ts` creates the four handlers outside the composers.
- `teamToolGating` is always created and returns early when team mode is off.

## Hooks whose name is misleading

- `bashFileReadGuard` only adds a warning. It does not block.
- `writeExistingFileGuard` covers `write` only, not `edit`. One read permits one overwrite; `.omo/` paths are exempt.
- `notepadWriteGuard` blocks `write` to `.omo/notepads` and `.sisyphus/notepads`, because notepads are append-only.
- `planFormatValidator` runs after the write to `.omo/plans/*.md`. It warns about malformed checkboxes and can rewrite the plan's Effort line.
- `noSisyphusGpt` allows GPT models that have native Sisyphus support. For the others it switches the session to Hephaestus when that agent is registered.
- `todoDescriptionOverride` replaces the todo tool's description, not the todo items.
- `rulesInjector` injects rule files, not AGENTS.md. See `rules-injector/AGENTS.md`.

## Directories that are not live hooks

- `task-reminder/` is unwired work in progress. `ralph-loop/` is retired but `src/cli/run/continuation-state.ts` still reads its storage. Do not modify either casually.
- `shared/` holds cross-hook helpers. Send internal prompts through `shared/prompt-async-gate.ts`; a repository audit rejects raw `session.promptAsync` calls.
- `zauc-mocks-*` and `zauc-sync-mocks` hold `auto-update-checker` tests that use `mock.module()`. The prefix controls `bun test` file order, so do not rename them.
