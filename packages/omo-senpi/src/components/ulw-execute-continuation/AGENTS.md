# ulw-execute-continuation component

Continues a `ulw-execute` run after a turn settles, when this session owns an unfinished work plan in `.omo/boulder.json`. `agent-end-eligibility.ts` is shared: `ulw-loop` and `claim-receipt` use the same outcome gate.

## Deciding whether to continue

These rules hold for both continuation producers, this component and `ulw-loop`:

- Record the outcome on `agent_end` and decide on `agent_settled`. Only the second event guarantees that no automatic retry, compaction or queued continuation will run.
- Read the recorded payload at decision time and never cache it. A late user abort mutates that same event object while its boundary is open.
- A blocked outcome must not consume a continuation slot or a dedupe signature. Every skip is logged with its reason.
- Continue only after a last assistant message that stopped with `stop` or `length`, or as a `toolUse` without tool calls. A refusal, an abort, a host-owned retry, or an aborted error tool result after that message blocks it.
- `components/fallback-architect/detection.ts` holds the only refusal predicate. Do not add a second one.
- Consecutive continuations are capped at 8. A user-sourced input resets the count.
- Deliver through `ctx.idleCoordinator` when it exists, so a task completion and a continuation on the same idle edge become one wake. A refused enqueue is logged, because the next turn derives the continuation again.

## Boulder state

- Every read runs `reconcileStaleWorks` first with the sessions directory from `resolveAgentSessionsDirectory`, so a work left behind by a dead session becomes `paused` with `stale_since` instead of staying `active` (#8413).
- Ownership is matched on `senpi:<session_id>`, which the `ulw-execute` skill writes.
- A repeat is suppressed by the signature of work id, last update time and completed/total checkboxes.

## Order against ulw-loop

This component registers before `ulw-loop`, and `ulw-loop` defers whenever `findContinuableBoulderWork` returns a work for the session. Keep both, or one session gets two competing continuations.

`ulw-loop` fails closed without a session identity: the unscoped `.omo/ulw-loop/goals.json` is visible to every session in the directory, so it must never auto-continue from it. Its `agent_end` handler refreshes the footer even when the outcome is blocked, so a finished run never keeps its spinner.

## QA

`scripts/qa/policy-continuation-e2e.mjs` is the live proof. Its `--self-test` half is deterministic.
