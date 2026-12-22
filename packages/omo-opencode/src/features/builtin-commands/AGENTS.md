# src/features/builtin-commands/ - Built-in Slash Commands

`commands.ts` defines the built-in commands and wraps each template from `templates/`. `loadBuiltinCommands()` is called by [`command-config-handler.ts`](../../plugin-handlers/command-config-handler.ts), which merges the result with skills, user commands and plugin commands. A user command with the same name wins.

## Changing or adding a command

- Add the template in `templates/`, the definition in `commands.ts` and the name in `BuiltinCommandName` (`types.ts`).
- `BuiltinCommandNameSchema` in `src/config/schema/commands.ts` is a separate list that controls what `disabled_commands` accepts. Update it too. It does not include `handoff`, so that command cannot be disabled by name.
- `$ARGUMENTS`, `$SESSION_ID` and `$TIMESTAMP` are placeholders in the wrapper. Add only the ones the command needs.
- A template is only a prompt. State changes for `goal`, `stop-continuation` and `ulw-execute` happen in `src/plugin/command-execute-before.ts`, and in `src/plugin/tool-execute-before.ts` when the model calls the command through the `skill` tool. Change both paths together.
- `refactor` and `remove-ai-slops` append a team-mode addendum when team mode is enabled.
- `ulw-execute` runs as Atlas, or as Sisyphus when Atlas is not registered.
- The refactor template and `packages/shared-skills/skills/refactor/SKILL.md` must name each delegation category the same number of times. `refactor-skill-sync.test.ts` checks this.
