# /ulw-execute hook

Session tier hook behind `/ulw-execute`. It picks a Prometheus plan, creates or resumes the boulder state, creates the notepads and appends a context block to the prompt.

## Flow (`ulw-execute-hook.ts`)

1. Continue only if the prompt contains `<session-context>` and the marker `You are starting an Atlas work session.`.
2. Set the session agent to `atlas`, or to `sisyphus` if Atlas is not registered.
3. Run `reconcileStaleWorks` before reading the state. A work whose session died is still `active` on disk, and this is where it becomes `paused` (#8413).
4. Parse `<user-request>`: plan name, `--worktree <path>`, `--make-pr`, `--ship` and `--light`. An invalid worktree path produces setup instructions, not an error.
5. Without an explicit plan, look for the plan most recently mentioned in the session (`session-plan-affinity.ts`).
6. Build the context (`context-info-builder.ts`): resume, start the selected plan, or ask the user to choose.
7. Replace `$SESSION_ID` and `$TIMESTAMP` in every framework `<session-context>` region. An OpenCode retry can send the raw template again beside the processed text (#4480).
8. Append the context to the first text part.

## Plan selection

- Names match in this order: exact, normalized, then substring.
- If an explicit name matches nothing and exactly one plan is incomplete, that plan is started. Otherwise the user is asked.
- With several resumable works, the user chooses.
- A single resumable work is not resumed if the session's preferred plan is a different incomplete plan.

## Flags

`worktree-block.ts` turns the flags into prompt text. `--make-pr` hands over once the PR is open, and `--ship` continues until it is merged. Both imply a worktree. `--light` keeps the plan but replaces per-step checks with one final verification (#14388).

## Rules

- The hook fires on both `chat.message` and `command.execute.before`. Check `CONTEXT_INFO_MARKER` before appending, or the context is added twice.
- Notepads in `.omo/notepads/{planName}/` are append-only. Keep the `wx` flag in `notepad-scaffold.ts` so a second run cannot overwrite them.
- Do not resume a work whose plan is complete.
- Boulder state stores the `opencode:`-prefixed session ID, but `client.session.messages` needs the bare `ses_` ID (#5285).
- Git calls time out after 5 s and return null or an empty list on failure.
