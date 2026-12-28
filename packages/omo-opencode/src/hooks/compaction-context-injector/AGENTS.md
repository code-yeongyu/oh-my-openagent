# Compaction context injector

Continuation tier hook that carries session context across compaction and restores the agent, model and tools afterwards.

## Lifecycle

`src/plugin/session-compacting.ts` calls `capture`, `inject` and `restore` directly. The hook's own `event` handler covers the rest.

1. **Capture**, before compaction: save the session's current agent, model and tools as a checkpoint.
2. **Inject**, before compaction: add `COMPACTION_CONTEXT_PROMPT` and the delegated-task history to the summarizer's context.
3. **Restore**, on autocontinue and again on `session.compacted`: if the latest prompt config differs from the checkpoint, dispatch a no-reply internal prompt that sets it again (`recovery.ts`).
4. **Tail monitor**, on message events and `session.idle`: after 5 consecutive assistant messages without output, within 10 minutes of a compaction, run the restore again. Reasoning and tool parts count as output (`tail-monitor.ts`).

## Rules

- Restores have a 60 s cooldown per session. A dispatch that failed ambiguously also starts the cooldown, because the prompt may have been accepted.
- A checkpoint model that disagrees with the session's current model is dropped, not restored (`validated-model.ts`).
- Keep the constraints section of `compaction-context-prompt.ts` verbatim-only. The summary must not add or reword user constraints.

`../compaction-todo-preserver/` is the matching hook for todos.
