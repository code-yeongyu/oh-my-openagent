# .opencode/ - Legacy Project Skills and Commands

OpenCode's project-scope directory, kept while the repository moves to [`.agents/`](../.agents/AGENTS.md). It is frozen: change it only to mirror `.agents/`.

- `skills/` holds copies of `work-with-pr`, `github-triage` and `pre-publish-review`. Keep each byte-identical to its `.agents/skills/` copy, in the same commit. OpenCode loads the copy here when both exist.
- `command/` holds the slash commands `/get-unpublished-changes`, `/omomomo`, `/publish`, `/remove-deadcode` and `/security-research`. This is the copy OpenCode discovers; mirror it in `.agents/command/`.
- `background-tasks.json` is old tracked runtime state.

## Rules

- Never add a skill here that does not also exist in `.agents/`; new skills go to `.agents/` only.
- Give every `SKILL.md` a `name` and a `description`. The loader falls back to the directory name and an empty description, and the description decides when a skill is loaded.
- A project skill replaces a user skill or built-in skill of the same name. Never duplicate a built-in from `packages/skills-loader-core/src/features/builtin-skills/` here without a clear reason.
- Never commit `background-tasks.json` contents that include session IDs or token secrets.
- Never write a skill that calls `session.promptAsync` directly; go through `dispatchInternalPrompt` (root `AGENTS.md`, "Internal message injection is dangerous").
