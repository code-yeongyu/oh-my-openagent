# boulder-state - Work-Tracking State Machine (Core)

Tracks the active work plan (the "boulder") across sessions, worktrees and subagents in `<worktree-root>/.omo/boulder.json` (`schema_version: 2`). Plain functions over JSON, with no runtime dependencies.

## State model

- `BoulderState` holds `active_work_id` and a `works` map. The root-level fields (`active_plan`, `status`, `session_ids`, `task_sessions` and so on) mirror the active work.
- Write through `writeBoulderState()`, which syncs the root fields back into the active work entry. Reads pick the active work with `selectMirrorWork()` and copy it to the root.
- A state without a `works` map upgrades on read through `getBoulderWorks()`.
- `readBoulderState()` returns `null` for `{}`, arrays and non-objects.
- `writeBoulderState()` writes a self-ignoring `.omo/.gitignore` (everything except `rules/`) only when it creates the directory.

## Where to look

| Area | File |
|------|------|
| Reads, writes, sessions, tasks | `src/storage/read-state.ts`, `write-state.ts`, `session.ts`, `task.ts` |
| Stale works | `src/storage/stale-work.ts` |
| One completion nudge per work, kept across restarts | `src/storage/completion-nudge.ts` |
| Plan grammar and progress | `src/plan-checklist.ts`, `src/top-level-task.ts`, `src/storage/plan-progress.ts` |
| Momus review artifacts beside a plan (`<plan>.reviews/`) | `src/storage/review-artifacts.ts` |

## Consumers

- `omo-opencode`: `features/boulder-state/` re-exports, the `atlas`, `ulw-execute`, `plan-format-validator` and `momus-review-persistence` hooks, and the `boulder` CLI command.
- `omo-senpi`: `src/components/ulw-execute-continuation/`.
- The Codex component `packages/omo-codex/plugin/components/ulw-execute-continuation/` does not import this package. It keeps its own `src/boulder-reader.ts` and `src/plan-checklist.ts`, so mirror a grammar or state change there by hand.

## Rules

- Session ids carry an `opencode:`, `codex:` or `senpi:` prefix. A bare id defaults to `opencode:`, so Senpi callers must pass `senpi:<id>` to reads such as `getWorkForSession`.
- Task upserts reject the reserved keys `__proto__`, `prototype` and `constructor`.
- `completeBoulder` is the only completion transition. A work whose session died is demoted instead (#8413): `reconcileStaleWorks` moves an `active` work to `paused` and stamps `stale_since` when its newest activity (session transcripts, `updated_at`, `started_at`) is older than `OMO_BOULDER_STALE_WORK_THRESHOLD_MS` (default 6 h) or unknown.
- `reconcileStaleWorks` swallows every failure, writes nothing when nothing is stale, and never touches `completed`, `abandoned` or status-less works.
- `selectActiveWork` and `appendSessionIdForWork` reactivate a work that carries `stale_since`. A work paused without the stamp stays paused.
- Both ulw-execute read paths (the OpenCode hook and the Senpi component) call `reconcileStaleWorks` first and pass the sessions directory in. This package resolves no home path itself.

## Plan grammar

- Structured mode applies when a `## TODOs` or `## Final Verification Wave` heading exists. It counts only labeled rows in those sections: `N` or `T<n>[.<n>[a]]` under TODOs, `F<n>` or `H<n>` under the final wave.
- Otherwise simple mode counts every top-level checkbox. A structured parse that counts nothing falls back to simple mode when checkboxes exist under another heading.
- `[x]` is completed and `[ ]` is remaining. `[~]` (blocked) counts toward the total only, so it never keeps a continuation alive.
- Fenced code and indented checkboxes are skipped. `isStructuredTaskRow` exposes the row grammar to the plan-format validator.
