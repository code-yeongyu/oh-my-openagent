# Atlas hook - boulder continuation

Continuation tier hook. It keeps a session working while its boulder plan has open tasks, and it reminds orchestrator sessions to delegate and verify. A session counts only if it is registered in the boulder state (`resolve-active-boulder-session.ts`); paused and abandoned works are ignored.

## Idle decision gate

`idle-event.ts` checks these in order. A failed check skips the continuation.

1. The session belongs to an active boulder work.
2. It is not waiting for final-wave approval.
3. The plan has open tasks and the work is not `completed`. A completed work is terminal, even if the plan file shows open tasks again (#4744). A finished plan gets a completion nudge instead.
4. A tracked descendant session runs the agent the work requires (`idle-session-eligibility.ts`).
5. The continuation is not stalled. Three continuations in a row without a successful `bash`, `edit` or `write` call stall it (`tool-progress.ts`); a successful call or a plan change resets the count.
6. The idle does not directly follow an abort or a runtime-error retry.
7. Fewer than 10 consecutive prompt failures, or 5 minutes have passed since the last one.
8. No background tasks are running, and `/stop-continuation` is not active.
9. The 5 s cooldown has passed and the session is still idle after the settle check.

Running background tasks and an active cooldown schedule a retry; the other skips wait for the next event. Constants are in `idle-constants.ts`. A non-abort `session.error` runs the same gate.

## Tool handlers

These apply only when the caller is an orchestrator session. The exception is tool progress for the stall check, which `tool-execute-after.ts` records for every session.

- `tool-execute-before.ts` warns on `write` or `edit` outside `.omo/`. The policy is warn-only by design, so urgent direct fixes stay possible.
- For `task` calls it prepends the single-task directive and records which plan task the call belongs to. If two pending calls claim the same task, session persistence for the later one is skipped as ambiguous.
- `tool-execute-after.ts` adds verification reminders and updates task timers.
- `final-wave-approval-gate.ts` pauses continuation until the user replies, once every pending final-wave task has returned `VERDICT: APPROVE`.

## Working here

- `atlas-lifecycle-store.ts` owns per-session state and pending-call maps. Route new state through it so session cleanup and `dispose` cover it.
- A prompt dispatch that fails ambiguously after it was sent counts as injected. Retrying it would send the continuation twice.
- `todo-continuation-enforcer/` is the sibling hook driven by the todo list instead of the boulder plan.
