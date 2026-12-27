# src/features/opencode-skill-loader/ - Skill Loader Adapter

Most files here re-export `packages/skills-loader-core/src/features/opencode-skill-loader/`. Its [`AGENTS.md`](../../../../skills-loader-core/src/features/opencode-skill-loader/AGENTS.md) documents discovery sources, scope priority and the SKILL.md format. Change discovery, parsing and merging there.

Only two files hold OpenCode-specific code:

- `opencode-shell-skill-content.ts` wraps skill resolution so that git skill content uses the shell OpenCode will run.
- `skill-content.ts` re-exports the Core module but replaces `injectGitMasterConfig`, `resolveMultipleSkills` and `resolveMultipleSkillsAsync` with those wrapped versions. Import them from `skill-content.ts`. The barrel `index.ts` exports the unwrapped Core versions.
