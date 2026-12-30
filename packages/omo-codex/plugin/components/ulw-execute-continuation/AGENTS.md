# ulw-execute-continuation: Stop-hook plan continuation

Blocks a Codex `Stop` while the session's Boulder plan is unfinished, and sweeps expired evidence on `SessionStart`. Component conventions are in `plugin/AGENTS.md`.

## Layout

- `src/codex-hook.ts`: the Stop hook. It fills the `{{...}}` placeholders in `directive.md`; keep the two in step.
- `src/boulder-reader.ts`: reads `.omo/boulder.json` and picks the newest work that lists the session.
- `src/plan-checklist.ts`: counts plan rows. It mirrors the grammar in `packages/boulder-state`, so change both together.
- `src/evidence-retention-hook.ts`: runs ulw-loop's `.omo/evidence/` retention sweep with `evidence.retention_days` from the unified config.

## When the hook continues

- Only sessions listed in `.omo/boulder.json` as `codex:<session_id>` continue, and only while the work is `active` or `paused`.
- The plan needs a readable top-level checklist (`total > 0`). A fully checked plan still blocks Stop until the final gate runs and the work is marked completed.
- Structured rows count under `## TODOs` (`N`, `T<n>`) and `## Final Verification Wave` (`F<n>`, `H<n>`). If those sections are missing or count nothing, every top-level checkbox counts. `[~]` (blocked) counts toward `total` only.

## When it must stay silent

- `stop_hook_active` is true, or the input is malformed. Never let the hook block a turn because of malformed input.
- The transcript contains a context-pressure marker. This prevents an endless continuation loop once the context window is full; keep its test.
- `last_assistant_message` reports a conclusive external blocker: `<ulw-execute-blocked-external>` alone on the first line, or on the second line right after `ULTRAWORK MODE ENABLED!`, followed by at least one non-empty line. Reject the marker everywhere else, so that quoted text cannot skip the guard.
- The event is `SubagentStop`. The `hook subagent-stop` subcommand is an unregistered compatibility no-op and must never inject a root plan.

## Constraints

- Never make a network call from the hook.
- Keep the directive in `directive.md`; it is read at runtime, so do not inline it into TypeScript.
- The evidence sweep must be skipped when the config cannot be loaded cleanly, rather than run on the default retention. It must refuse a directory that is or contains the home directory, and must not follow symlinks.
- Keep each `src/` file under 250 pure lines and split by responsibility before reaching that. No default exports, except in `vitest.config.ts`.

Use `npm test` and `npm run check`. `README.md` has a Stop-hook smoke test.
