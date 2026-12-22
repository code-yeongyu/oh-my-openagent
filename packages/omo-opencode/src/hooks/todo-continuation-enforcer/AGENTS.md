# Todo continuation enforcer

Continuation tier hook that prompts a session to keep working while its todo list has open items. On `session.idle` it shows a 2 s countdown toast and then injects `CONTINUATION_PROMPT`. It is not limited to the main session.

## What stops a continuation

`idle-event.ts` is the decision gate, and `continuation-injection.ts` repeats the important checks after the countdown. A continuation is skipped when:

- the session was cancelled, is recovering, was aborted within 3 s, or is a sync subagent already handed back to its parent;
- a token-limit or non-retryable request error was seen, because sending the same request again would fail again;
- background tasks are running or a parent wake is pending;
- the transcript guards in `../shared/idle-continuation-guards.ts` match (aborted reply, unanswered question, open assistant turn);
- no todo is open. `completed`, `cancelled`, `blocked` and `deleted` items do not count as open;
- 5 consecutive injections failed. The count resets 5 minutes after the last attempt;
- the cooldown is active: 5 s, doubled per consecutive failure up to 32 times;
- the agent is in `DEFAULT_SKIP_AGENTS` (`prometheus`, `compaction`, `plan`) or lacks write permission;
- the latest message is a compaction marker, or the compaction guard is still armed;
- `/stop-continuation` is active;
- the turn-boundary pause below is set, or 3 continuations made no todo progress.

Any new message or tool activity cancels a running countdown. User messages in the first 500 ms are ignored.

## Turn-boundary pause

After an injection the hook watches the next turn (`non-idle-events.ts`, `session-state.ts`) and may set `continuationBlockReason`:

- `directive-response`: the assistant answered but no todo changed status.
- `user-interruption`: a real user message arrived during the continuation. Synthetic and internal messages do not count. If `message.updated` has no parts, classification waits for `message.part.updated` through `pendingUserMessageID`.

Real todo progress, an abort or a new injection clears the pause. Progress means a todo changed status; edits to its text or priority do not count (#4013).

## Working here

- An injection that fails ambiguously after dispatch counts as sent.
- `CONTINUATION_PROMPT` tells the agent that a denied permission is final. Keep that line.
- `../atlas/` continues sessions that belong to a boulder plan. The two hooks do not check for each other. Both send through the internal prompt gate, which deduplicates repeated prompts for 5 s.
