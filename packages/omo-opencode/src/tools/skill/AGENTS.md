# `skill` tool

Loads a skill's instructions by name, or expands a slash command by name without the leading slash. Skills are matched before commands.

## Flow (`tools.ts`)

1. Match the name against loaded skills: exact, then alias, then an unambiguous short name. If nothing matches, merge OpenCode's native skills and try again.
2. Ask for the host's `skill` permission, then enforce the skill's agent restriction.
3. Load the body (`skill-body.ts`). If the skill declares MCP servers, append their tools, resources and prompts (`mcp-capability-formatter.ts`).
4. If no skill matches, expand a matching command from `../slashcommand/`. Otherwise fail with suggestions.

Discovery lives in `src/features/opencode-skill-loader/` and `packages/skills-loader-core`. Skill matching and scope priority are re-exported from the same package.

## Description text

The tool description is part of the cached prompt prefix, so it must be identical across processes.

- Sort only with `sortByScopePriority`: project, user, OpenCode, then the rest, with ties broken by name in code-unit order (#9432).
- Agent-restricted skills must not be listed. The initial build and `buildDescription` filter them, but the rebuild inside `execute` does not. The restriction itself is enforced when the skill is called.
- A skill is omitted when OpenCode core already lists the same name at the same file. If core's list is unavailable, nothing is omitted, so no skill disappears from both lists.

## Security rules

- Read project skill files through `readSkillFileChecked`. It blocks links that escape the allowed roots. A blocked skill must stay unloaded and report its own error, without hiding the skills after it (#10693).
- `skill-mcp-authority.ts` decides whether a skill's MCP server is trusted, and `../skill-mcp/` uses it too. Keep the provenance and the declaration re-check when you change it.
- Pass `ctx.directory` as `directory`. `process.cwd()` is not the project directory inside OpenCode.

## Tests

Tests that need module mocks live in `zauc-mocks-skill-tools/`. The prefix controls `bun test` file order, so keep it.
