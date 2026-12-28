# builtin-skills/ - Built-in Skill Catalog

Skills compiled into the OpenCode plugin. `createBuiltinSkills()` in `skills.ts` builds the list, and any discovered skill of the same name replaces a built-in one (scope priority in `../opencode-skill-loader/merger/scope-priority.ts`).

## Where the text comes from

- `git.ts` builds OpenCode's own template from `git-master-sections/`. The shared `packages/shared-skills/skills/git/SKILL.md` is a separate body for the native and Codex editions. The retired name `git-master` still resolves to `git`.
- `security-research.ts`, `hyperplan.ts` and `dev-browser.ts` use the resource directories beside `skills/`.
- `frontend`, `review-work`, `remove-ai-slops`, `init-deep`, `debugging` and `visual-qa` load the shared SKILL.md through `skill-file-loader.ts`. Edit them in `packages/shared-skills/skills/`.

## Selection

- `browserProvider` (config `browser_automation_engine.provider`) picks exactly one browser skill: `playwright` (default, backed by the Playwright MCP), `playwright-cli` or `dev-browser`.
- `browser_automation_engine.playwright_mcp_args` appends CLI flags to the default `npx @playwright/mcp@latest` command, for example `--no-sandbox`. Only the `playwright` provider reads it.
- `team-mode` is added only when `team_mode.enabled` is true, so agents never see docs for `team_*` tools they do not have.
- `disabledSkills` removes skills by name. `resolveActiveBuiltinSkills({ systemMcpNames })` also drops a skill whose MCP name a system MCP already uses.

## Adding a skill

1. Create `skills/{name}.ts` exporting a `BuiltinSkill` (`name`, `description`, `template`, optional `mcpConfig`), and export it from `skills/index.ts`.
2. Add it to the list in `createBuiltinSkills()`. For a conditional skill, add an option and test it there, as `teamModeEnabled` does; `BuiltinSkill` has no condition field.
3. Put resources in a sibling directory `{name}/`.
4. Add the name to `BuiltinSkillNameSchema` in `packages/omo-opencode/src/config/schema/agent-names.ts` so users can disable it.
