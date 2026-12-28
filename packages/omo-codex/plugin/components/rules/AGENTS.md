# rules: project and bundled rule injection

Injects rule files into Codex context from `SessionStart`, `UserPromptSubmit`, `PostToolUse` and `PostCompact`. Discovery, parsing and matching come from `packages/rules-engine`; fix those there. Component conventions are in `plugin/AGENTS.md`.

## Layout

- `src/codex-hook.ts`: the four hook functions and the main behavioral hotspot. `src/static-injection.ts` holds the static path.
- `src/persistent-cache.ts`, `src/post-compact-*.ts`: persisted dedup state and the claims that let one hook recover rules after compaction.
- `src/session-state-lock.ts`: `withSessionStateLock` returns `SESSION_STATE_LOCK_CONTENDED` instead of throwing; handle that value.
- `src/post-compact-budget.ts`: per-model context windows used to size injection after compaction. Add new default models here, including their `-fast` slugs.
- `src/tool-paths.ts`: file paths from Codex tool payloads.
- `src/transcript-search.ts`, `src/transcript-rule-filter.ts`: skip rules that are already in the transcript.
- `bundled-rules/`: shipped rules. `packages/rules-engine/src/engine/finder.ts` selects the `hephaestus/` variant by model slug, defaulting to `gpt-5.5.md`, so a new variant file also needs an entry there.

## Constraints

- Keep `SessionStart`, `UserPromptSubmit` and `PostToolUse` behavior covered by tests.
- Keep path extraction for reads, edits, `apply_patch` and shell-style tools covered by tests, even though the shipped `PostToolUse` matcher is only `^apply_patch$`.

## Commands

- `npm test` (builds, then runs vitest without file parallelism), `npm run check`
- `npm pack --dry-run`: package smoke test
- `npm run bench`: builds and runs `scripts/bench-codex-rules.mjs`
- `node dist/cli.js hook session-start < fixture.json`: smoke-test static injection; use `hook post-tool-use` for dynamic injection
