# .agents/ - Project Skills and Commands

The authoritative home of this repository's project-scope skills and commands, and a superset of the older `.opencode/`. New skills go here only.

## Skills

| Skill | Purpose |
|-------|---------|
| `work-with-pr/` | Full PR lifecycle in a task-owned worktree |
| `github-triage/` | Read-only issue and PR triage with evidence reports |
| `pre-publish-review/` | Multi-agent release gate before a publish |
| `hyperplan/` | Adversarial multi-agent planning. OpenCode ships its own builtin copy from `packages/skills-loader-core/`. |
| `codex-qa/` | Codex Light QA: a real `codex app-server` on an isolated `CODEX_HOME` with a local mock model |
| `opencode-qa/` | OpenCode CLI, SSE and TUI QA in an isolated XDG sandbox |
| `senpi-qa/` | Live Senpi adapter and task-engine QA. `scripts/resolve-evidence-dir.mjs` picks the evidence path under the gitignored `.omo/evidence/omo-senpi-adapter/<slug>/`. |
| `tech-debt-audit/` | Repository debt audit that writes `TECH_DEBT_AUDIT.md` |
| `get-unpublished-changes/`, `omomomo/`, `publish/`, `remove-deadcode/`, `security-research/` | Skill forms of the commands of the same name |

The helper scripts of `codex-qa` and `opencode-qa` each have a `--self-test`.

## Keeping the two directories in step

- `work-with-pr`, `github-triage` and `pre-publish-review` exist in both directories and must stay byte-identical. Update both copies in the same commit; no test catches drift.
- `command/` must hold the same `*.md` files in both directories. The loaders in `packages/` discover project commands only under `.opencode/command` and `.opencode/commands`, so a command added only here never runs in OpenCode.
- When both directories hold a skill of the same name, OpenCode loads the `.opencode/` copy: its scope `opencode-project` outranks `.agents/`, which is `project` (`packages/skills-loader-core/src/features/opencode-skill-loader/merger/scope-priority.ts`). An edit made only here therefore has no effect there.
- Never add a skill to `.opencode/` that does not also exist here.
- Never delete `.opencode/` until the multi-harness refactor lands.

## Other contents

- `skills/.npmignore` and `command/.npmignore` keep internal-only paths (`__*`, `.private/`, `.draft/`) out of the npm package. They sit beside the content because a root `.npmignore` does not apply to directories listed in `package.json#files`; `script/package-layout-exclusion.test.ts` enforces them.
- `background-tasks.json` is old tracked runtime state. Never commit new session IDs or secrets in it.
